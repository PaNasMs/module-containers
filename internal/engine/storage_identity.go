package engine

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"
)

const (
	msgStorageChanged = "Storage changed or disconnected at %s. Reconnect the original filesystem before starting the application."
	msgStorageUnknown = "Cannot verify storage at %s. Check the mount and try again."
)

type storageIdentity struct {
	Target   string `json:"target"`
	Resolved string `json:"resolved,omitempty"`
	Source   string `json:"source,omitempty"`
	UUID     string `json:"uuid,omitempty"`
	FSType   string `json:"fstype"`
	FSRoot   string `json:"fsroot"`
}
type storageSet map[string]storageIdentity

func readStorage(ctx context.Context, path string) (storageIdentity, error) {
	var empty storageIdentity
	resolved, err := filepath.EvalSymlinks(path)
	if err != nil {
		return empty, fmt.Errorf(msgHostFolder, path)
	}
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	raw, err := command(ctx, "", "findmnt", "--json", "--first-only", "--target", resolved, "--output", "TARGET,SOURCE,FSTYPE,UUID,FSROOT")
	var data struct{ Filesystems []storageIdentity }
	if err != nil || json.Unmarshal([]byte(raw), &data) != nil || len(data.Filesystems) != 1 {
		return empty, fmt.Errorf(msgStorageUnknown, path)
	}
	m := data.Filesystems[0]
	if m.Target == "" || m.Source == "" || m.FSType == "" || m.FSType == "autofs" {
		return empty, fmt.Errorf(msgStorageUnknown, path)
	}
	if resolved != path {
		m.Resolved = resolved
	}
	if m.UUID != "" {
		m.Source = ""
	}
	if m.Target == "/" || strings.HasPrefix(resolved, "/srv/") {
		// An unmounted persistent volume can still leave an empty directory on the OS partition.
		table, err := os.ReadFile("/etc/fstab")
		if err != nil && !os.IsNotExist(err) {
			return empty, fmt.Errorf(msgStorageUnknown, path)
		}
		for _, line := range strings.Split(string(table), "\n") {
			fields := strings.Fields(line)
			if len(fields) < 3 || strings.HasPrefix(fields[0], "#") {
				continue
			}
			dest := strings.ReplaceAll(fields[1], `\040`, " ")
			if dest != "/" && dest != m.Target && !strings.HasPrefix(m.Target, dest+"/") && (resolved == dest || strings.HasPrefix(resolved, dest+"/")) {
				return empty, fmt.Errorf(msgStorageChanged, path)
			}
		}
	}
	return m, nil
}
func (e *Engine) storageFor(ctx context.Context, config map[string]any, previous storageSet) (storageSet, error) {
	var found storageSet
	services, _ := config["services"].(map[string]any)
	for _, entry := range services {
		svc, _ := entry.(map[string]any)
		volumes, _ := svc["volumes"].([]any)
		for _, v := range volumes {
			mount, _ := v.(map[string]any)
			if mount["type"] != "bind" {
				continue
			}
			path, _ := mount["source"].(string)
			if _, ok := found[path]; ok {
				continue
			}
			if !filepath.IsAbs(path) {
				return nil, errors.New(msgMountPath)
			}
			current, err := e.storageIdentity(ctx, path)
			if err != nil {
				return nil, err
			}
			if stored, ok := previous[path]; ok && current != stored {
				return nil, fmt.Errorf(msgStorageChanged, path)
			}
			if found == nil {
				found = storageSet{}
			}
			found[path] = current
		}
	}
	return found, nil
}

func (e *Engine) storageIdentity(ctx context.Context, path string) (storageIdentity, error) {
	if e.identify != nil {
		return e.identify(ctx, path)
	}
	return readStorage(ctx, path)
}

const storageLabel = "com.panasms.bind-identity"

type containerMount struct{ Type, Source string }

// Do not query the Docker socket here. Socket activation can start the very
// workloads whose mounts we need to verify. Read only daemon restart candidates.
func (e *Engine) checkEngineLaunch(ctx context.Context, dataRoot string) error {
	if !filepath.IsAbs(dataRoot) {
		return errors.New("Docker data directory is unavailable")
	}
	root := filepath.Join(dataRoot, "containers")
	entries, err := os.ReadDir(root)
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil {
		return err
	}
	for _, entry := range entries {
		if !entry.IsDir() || len(entry.Name()) != 64 || !hashRE.MatchString(entry.Name()) {
			continue
		}
		dir := filepath.Join(root, entry.Name())
		var host struct{ RestartPolicy struct{ Name string } }
		raw, err := os.ReadFile(filepath.Join(dir, "hostconfig.json"))
		if err != nil || json.Unmarshal(raw, &host) != nil {
			return fmt.Errorf(msgStorageUnknown, dir)
		}
		policy := host.RestartPolicy.Name
		if policy != "always" && policy != "unless-stopped" {
			continue
		}
		var c struct {
			Config                 struct{ Labels map[string]string }
			HasBeenManuallyStopped bool
			HasBeenStartedBefore   *bool
			MountPoints            map[string]containerMount
		}
		raw, err = os.ReadFile(filepath.Join(dir, "config.v2.json"))
		if err != nil || json.Unmarshal(raw, &c) != nil {
			return fmt.Errorf(msgStorageUnknown, dir)
		}
		if (c.HasBeenStartedBefore != nil && !*c.HasBeenStartedBefore) || (policy == "unless-stopped" && c.HasBeenManuallyStopped) {
			continue
		}
		labels := c.Config.Labels
		project := labels[composeProject]
		if !nameRE.MatchString(project) || labels[restoredLabel] == "true" {
			continue
		}
		if _, err := os.Stat(filepath.Join(e.root, "projects", project)); os.IsNotExist(err) && labels[projectLabel] == "" {
			continue
		}
		var mounts []containerMount
		for _, mount := range c.MountPoints {
			mounts = append(mounts, mount)
		}
		if err = e.checkBinds(ctx, labels, mounts); err != nil {
			return err
		}
	}
	return nil
}

// The digest stays on the container even when later deployments remove its service.
func bindDigest(svc map[string]any, saved storageSet) string {
	mounts, _ := svc["volumes"].([]any)
	binds := storageSet{}
	for _, entry := range mounts {
		mount, _ := entry.(map[string]any)
		path, _ := mount["source"].(string)
		if identity, ok := saved[path]; ok && mount["type"] == "bind" {
			binds[path] = identity
		}
	}
	if len(binds) == 0 {
		return ""
	}
	return fingerprint(binds)
}

func strictBinds(svc map[string]any) {
	mounts, _ := svc["volumes"].([]any)
	for _, value := range mounts {
		m, _ := value.(map[string]any)
		if m["type"] != "bind" {
			continue
		}
		bind, _ := m["bind"].(map[string]any)
		if bind == nil {
			bind = map[string]any{}
			m["bind"] = bind
		}
		bind["create_host_path"] = false
	}
}

func (e *Engine) checkContainerLaunch(ctx context.Context, id string) error {
	var c struct {
		Config struct{ Labels map[string]string }
		Mounts []containerMount
	}
	if err := e.docker.Call(ctx, "GET", "/containers/"+id+"/json", nil, &c); err != nil {
		return err
	}
	return e.checkStorageAndClients(ctx, c.Config.Labels, c.Mounts, true)
}

func (e *Engine) checkBinds(ctx context.Context, labels map[string]string, mounts []containerMount) error {
	return e.checkStorageAndClients(ctx, labels, mounts, false)
}

func (e *Engine) checkStorageAndClients(ctx context.Context, labels map[string]string, mounts []containerMount, runningEngine bool) error {
	var saved, prior storageSet
	name := labels[composeProject]
	if nameRE.MatchString(name) && labels[restoredLabel] != "true" {
		w, _, err := readProject(filepath.Join(e.root, "projects", name))
		if err != nil && (!os.IsNotExist(err) || labels[projectLabel] != "") {
			return err
		}
		if err == nil {
			if err = checkOwnership(name, w.ProjectID, []Container{{Labels: labels}}); err != nil {
				return err
			}
			if runningEngine && len(w.Reuse) > 0 {
				var relevant []reuseBinding
				for _, binding := range w.Reuse {
					if slices.Contains(binding.Clients, labels[composeService]) {
						relevant = append(relevant, binding)
					}
				}
				if err := e.checkReuse(ctx, name, relevant); err != nil {
					return err
				}
			}
			saved = w.Storage
			if w.Previous != nil {
				prior = w.Previous.Storage
			}
		}
	}
	actual := storageSet{}
	for _, m := range mounts {
		if m.Type != "bind" {
			continue
		}
		identity, err := e.storageIdentity(ctx, m.Source)
		if err != nil {
			return err
		}
		actual[m.Source] = identity
		old, ok := saved[m.Source]
		if !ok {
			old, ok = prior[m.Source]
		}
		if ok && old != identity {
			return fmt.Errorf(msgStorageChanged, m.Source)
		}
	}
	if digest := labels[storageLabel]; digest != "" && digest != fingerprint(actual) {
		return fmt.Errorf(msgStorageChanged, name)
	}
	return nil
}
