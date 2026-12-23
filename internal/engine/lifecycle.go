package engine

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
)

const msgMissingVariables = "Set these missing Compose variables or give them a default value: %s"

var unsetVariable = regexp.MustCompile(`(?i)(?:The\s+)?(?:\\?["']?)([a-z_][a-z0-9_]*)(?:\\?["']?)\s+variable is not set`)

func missingVariables(stderr string) []string {
	var names []string
	seen := map[string]bool{}
	for _, match := range unsetVariable.FindAllStringSubmatch(stderr, -1) {
		if !seen[match[1]] {
			names = append(names, match[1])
			seen[match[1]] = true
		}
	}
	sort.Strings(names)
	return names
}

func (e *Engine) lifecycle(ctx context.Context, a Action) error {
	dir := filepath.Join(e.root, "projects", a.Target)
	w, revision, err := readProject(dir)
	if err != nil {
		return errors.New(msgProjectUnreadable)
	}
	if a.Revision == "" || a.Revision != revision {
		return errors.New(msgProjectChanged)
	}
	if a.Action == "project.restart" && w.Pending {
		return errors.New(msgProjectChanged)
	}
	var containers []Container
	if err = e.docker.Call(ctx, "GET", "/containers/json?all=1", nil, &containers); err != nil {
		return err
	}
	if err = checkOwnership(a.Target, w.ProjectID, containers); err != nil {
		return err
	}
	switch a.Action {
	case "project.remove":
		if err = e.compose(ctx, a.Target, "down", "--timeout", "30"); err != nil {
			return err
		}
		return os.Rename(dir, filepath.Join(e.root, "projects", ".removed-"+a.ID))
	case "project.stop":
		return e.compose(ctx, a.Target, "stop", "--timeout", "30")
	}
	var info struct{ DockerRootDir string }
	if err = e.docker.Call(ctx, "GET", "/info", nil, &info); err != nil {
		return err
	}
	if !filepath.IsAbs(info.DockerRootDir) {
		return errors.New("Docker data directory is unavailable")
	}
	if err = validateCompose(w.Config, info.DockerRootDir, e.root); err != nil {
		return err
	}
	w.Storage, err = e.storageFor(ctx, w.Config, w.Storage)
	if err != nil {
		return err
	}
	if a.Action == "project.restart" {
		if err = e.checkReuse(ctx, a.Target, w.Reuse); err != nil {
			return err
		}
		for _, c := range containers {
			if c.Labels[composeProject] == a.Target && !oneOff(c) {
				if err = e.checkContainerLaunch(ctx, c.ID); err != nil {
					return err
				}
			}
		}
		return e.compose(ctx, a.Target, "restart", "--timeout", "30")
	}
	if _, err = os.Stat(filepath.Join(dir, "workspace.json")); os.IsNotExist(err) {
		w.Form = true
	} else if err != nil {
		return err
	}
	host, err := e.docker.HostPlatform(ctx)
	if err != nil {
		return err
	}
	services := w.Config["services"].(map[string]any)
	pinned := len(w.ImageIDs) > 0
	if pinned {
		services, err = pinnedServices(services, w.ImageIDs)
		if err != nil {
			return err
		}
	}
	images, err := e.inspectProjectImages(ctx, services, host)
	if err != nil {
		return err
	}
	ids, err := e.resolveProjectImages(ctx, a.ID, images)
	if err != nil {
		return err
	}
	if !pinned {
		w.ImageIDs = ids
	}
	return e.launchWorkspace(ctx, a.Target, w)
}

func allowedRetry(dir string, a Action) bool {
	w, revision, err := readProject(dir)
	if err != nil || !w.Pending || !w.Form {
		return false
	}
	if w.CreationID == "" {
		// Legacy markers carried no operation ID. Require the exact saved draft.
		return w.ProjectID == "" && revision != "" && revision == a.Revision
	}
	return w.CreationID == a.RetryID || w.CreationID == a.ID
}

// Old form deployments persisted an immutable image reference but no separate ID map.
func recoverPins(w *savedWorkspace) {
	if len(w.ImageIDs) != 0 {
		return
	}
	services, _ := w.Config["services"].(map[string]any)
	ids := map[string]string{}
	for _, value := range services {
		svc, _ := value.(map[string]any)
		ref, _ := svc["image"].(string)
		if !strings.HasPrefix(ref, "sha256:") || len(ref) != 71 || !hashRE.MatchString(ref) {
			return
		}
		ids[ref] = ref
	}
	if len(ids) > 0 {
		w.ImageIDs = ids
	}
}
