package engine

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"gopkg.in/yaml.v3"
)

type projectDraft struct {
	Reuse     []reuseBinding `json:"reuse,omitempty"`
	Compose   string         `json:"compose"`
	Env       string         `json:"env"`
	Directory string         `json:"directory"`
}
type workspaceRevision struct {
	Storage storageSet `json:"storage,omitempty"`
	Form    bool       `json:"form,omitempty"`
	projectDraft
	ImageIDs   map[string]string `json:"imageIDs"`
	ConfigHash string            `json:"configHash"`
	Normalized bool              `json:"normalized,omitempty"`
}
type savedWorkspace struct {
	ProjectID  string             `json:"projectId,omitempty"`
	CreationID string             `json:"creationId,omitempty"`
	Form       bool               `json:"form,omitempty"`
	Storage    storageSet         `json:"storage,omitempty"`
	Previous   *workspaceRevision `json:"previous,omitempty"`
	Pending    bool               `json:"pending,omitempty"`

	ImageIDs map[string]string `json:"imageIDs,omitempty"`
	projectDraft
	Config map[string]any `json:"config"`
}
type servicePlan struct {
	Name   string   `json:"name"`
	Image  string   `json:"image"`
	Ports  []string `json:"ports"`
	Mounts []string `json:"mounts"`
	Change string   `json:"change"`
}
type projectPlan struct {
	Matches      []reuseMatch   `json:"matches,omitempty"`
	Clients      []string       `json:"clients,omitempty"`
	Reuse        []reuseBinding `json:"reuse,omitempty"`
	Updated      []string       `json:"updated,omitempty"`
	ProjectID    string         `json:"projectId,omitempty"`
	ContainerIDs []string       `json:"containerIds,omitempty"`
	Rollback     bool           `json:"rollback"`

	Images   []planImage   `json:"images"`
	Services []servicePlan `json:"services"`
	Token    string        `json:"token"`
}

func fingerprint(v any) string { b, _ := json.Marshal(v); return fmt.Sprintf("%x", sha256.Sum256(b)) }

// Older engines expect a string here and must reject a workspace whose
// resolved model depends on bindings they cannot enforce or round-trip.
type boundSource struct {
	Version int            `json:"version"`
	YAML    string         `json:"yaml"`
	Reuse   []reuseBinding `json:"reuse,omitempty"`
}
type workspaceFile struct {
	savedWorkspace
	Compose json.RawMessage `json:"compose"`
}

func saveWorkspace(path string, w savedWorkspace) error {
	if len(w.Reuse) == 0 && (w.Previous == nil || len(w.Previous.Reuse) == 0) {
		return atomic(path, w)
	}
	data, err := json.Marshal(boundSource{Version: 2, YAML: w.Compose, Reuse: w.Reuse})
	if err != nil {
		return err
	}
	w.Reuse = nil
	return atomic(path, workspaceFile{w, data})
}

func readProject(dir string) (savedWorkspace, string, error) {
	var w savedWorkspace
	data, err := os.ReadFile(filepath.Join(dir, "workspace.json"))
	if err == nil {
		var file workspaceFile
		if err = json.Unmarshal(data, &file); err != nil {
			return w, "", err
		}
		w = file.savedWorkspace
		if len(file.Compose) > 0 && file.Compose[0] == '{' {
			var src boundSource
			if json.Unmarshal(file.Compose, &src) != nil || src.Version != 2 || src.YAML == "" || len(src.Reuse) == 0 && (w.Previous == nil || len(w.Previous.Reuse) == 0) {
				return w, "", errors.New(msgProjectUnreadable)
			}
			w.Compose, w.Reuse = src.YAML, src.Reuse
		} else if len(file.Compose) > 0 {
			err = json.Unmarshal(file.Compose, &w.Compose)
		}
		if err == nil && w.ProjectID == "" && !w.Form {
			replaceDollars(w.Config, "$$", "$")
		}
		return w, fingerprint(data), err
	}
	if !os.IsNotExist(err) {
		return w, "", err
	}
	data, err = os.ReadFile(filepath.Join(dir, "compose.json"))
	if err != nil {
		return w, "", err
	}
	err = json.Unmarshal(data, &w.Config)
	w.Form = true
	w.Pending = legacyPending(dir)
	w.Compose = strings.ReplaceAll(string(data), "$", "$$")
	return w, fingerprint(data), err
}

// Check file-loading directives before handing a draft to the privileged Compose CLI.
func checkSource(source, env string) error {
	if len(source) > 256<<10 || len(env) > 64<<10 {
		return errors.New("Compose input is too large")
	}
	var doc map[string]any
	decoder := yaml.NewDecoder(strings.NewReader(source))
	if err := decoder.Decode(&doc); err != nil {
		return errors.New("Invalid Compose YAML")
	}
	if decoder.Decode(new(any)) != io.EOF {
		return errors.New("Use one Compose document")
	}
	if _, ok := doc["include"]; ok {
		return errors.New("External Compose files are not supported")
	}
	for _, section := range []string{"configs", "secrets"} {
		entries, _ := doc[section].(map[string]any)
		for _, entry := range entries {
			m, _ := entry.(map[string]any)
			if _, ok := m["file"]; ok {
				return errors.New("File-based secrets/configs are not supported")
			}
		}
	}
	services, _ := doc["services"].(map[string]any)
	if len(services) == 0 {
		return errors.New("Compose must contain services")
	}
	for name, entry := range services {
		m, _ := entry.(map[string]any)
		for _, field := range []string{"include", "extends", "env_file", "label_file", "build", "credential_spec", "provider", "use_api_socket", "post_start", "pre_stop", "develop"} {
			if _, ok := m[field]; ok {
				return fmt.Errorf("%s: %s is not supported in managed projects", name, field)
			}
		}
	}
	for _, line := range strings.Split(env, "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		key, _, ok := strings.Cut(line, "=")
		if !ok || !envKey.MatchString(key) || strings.HasPrefix(key, "COMPOSE_") || strings.HasPrefix(key, "DOCKER_") {
			return errors.New("Use NAME=value lines in the environment file; Docker control variables are reserved")
		}
	}
	return nil
}

var envKey = regexp.MustCompile(`^[A-Za-z_][A-Za-z_0-9]*$`)

func projectMembers(name, id, revision string, observed []Container) ([]string, error) {
	if err := checkOwnership(name, id, observed); err != nil {
		return nil, err
	}
	var ids []string
	for _, c := range observed {
		if c.Labels[composeProject] != name {
			continue
		}
		if revision == "" {
			return nil, errors.New(msgExternalProject)
		}
		if !oneOff(c) {
			ids = append(ids, c.ID)
		}
	}
	slices.Sort(ids)
	return ids, nil
}

func (e *Engine) prepareProject(ctx context.Context, a Action) (savedWorkspace, projectPlan, error) {
	var plan projectPlan
	w := savedWorkspace{projectDraft: projectDraft{Compose: a.Compose, Env: a.Env, Directory: a.Directory, Reuse: a.Reuse}}
	if !nameRE.MatchString(a.Target) {
		return w, plan, errors.New(msgProjectNameRule)
	}
	dir := filepath.Join(e.root, "projects", a.Target)
	previous, revision, err := readProject(dir)
	if err != nil && !os.IsNotExist(err) {
		return w, plan, err
	}
	if revision != a.Revision {
		return w, plan, errors.New(msgProjectChanged)
	}
	w.ProjectID = previous.ProjectID
	w.Form = a.Action == "image.create" || a.Action == "project.save"
	if a.Action == "project.save" && (!previous.Form || a.Revision == "" || a.Refresh || a.Rollback) {
		return w, plan, errors.New(msgProjectChanged)
	}
	if a.Action == "image.create" {
		w.CreationID = a.ID
	}
	if a.Refresh && (revision == "" || a.Rollback) {
		return w, plan, errors.New("Only existing projects can refresh images")
	}
	if a.Rollback {
		if previous.Previous == nil {
			return w, plan, errors.New(msgNoPrevious)
		}
		restore := previous.Previous
		a.Compose, a.Env, a.Directory = restore.Compose, restore.Env, restore.Directory
		w.projectDraft = restore.projectDraft
		w.ImageIDs = restore.ImageIDs
		w.Form = restore.Form
		plan.Rollback = true
	}
	if w.Form && len(w.Reuse) > 0 {
		return w, plan, errors.New(msgPlanChanged)
	}
	if err := checkSource(a.Compose, a.Env); err != nil {
		return w, plan, err
	}
	var existing []Container
	if err = e.docker.Call(ctx, "GET", "/containers/json?all=1", nil, &existing); err != nil {
		return w, plan, err
	}
	plan.ProjectID = previous.ProjectID
	plan.ContainerIDs, err = projectMembers(a.Target, w.ProjectID, revision, existing)
	if err != nil {
		return w, plan, err
	}
	var info struct{ DockerRootDir, OSType, Architecture string }
	if err = e.docker.Call(ctx, "GET", "/info", nil, &info); err != nil {
		return w, plan, err
	}
	if !filepath.IsAbs(info.DockerRootDir) {
		return w, plan, errors.New("Docker data directory is unavailable")
	}
	staging, err := os.MkdirTemp(filepath.Join(e.root, "projects"), ".draft-")
	if err != nil {
		return w, plan, err
	}
	defer os.RemoveAll(staging)
	base := staging
	if a.Directory != "" {
		if !filepath.IsAbs(a.Directory) {
			return w, plan, fmt.Errorf(msgHostFolder, a.Directory)
		}
		if err = safeBind(a.Directory, e.root, info.DockerRootDir); err != nil {
			return w, plan, err
		}
		s, err := os.Stat(a.Directory)
		if err != nil || !s.IsDir() {
			return w, plan, fmt.Errorf(msgHostFolder, a.Directory)
		}
		base = a.Directory
	}
	source := filepath.Join(staging, "compose.yaml")
	environment := filepath.Join(staging, ".env")
	if err = os.WriteFile(source, []byte(a.Compose), 0600); err != nil {
		return w, plan, err
	}
	if err = os.WriteFile(environment, []byte(a.Env), 0600); err != nil {
		return w, plan, err
	}
	raw, err := composeConfig(ctx, staging, "docker", "compose", "--env-file", environment, "--project-name", a.Target, "--project-directory", base, "-f", source, "config", "--format", "json")
	if err != nil {
		return w, plan, err
	}
	if json.Unmarshal([]byte(raw), &w.Config) != nil {
		return w, plan, errors.New("Could not read the resolved Compose configuration")
	}
	delete(w.Config, "name")
	// Older rollback records hashed Compose's escaped output.
	if a.Rollback && !previous.Previous.Normalized && previous.Previous.ConfigHash != fingerprint(w.Config) {
		return w, plan, errors.New(msgRollbackChanged)
	}
	// Compose config escapes literal dollars for reuse as input. Keep the resolved
	// form values unescaped here and escape once when writing the runtime file.
	replaceDollars(w.Config, "$$", "$")
	discover := a.Discover && !a.Rollback && !w.Form
	if discover || len(w.Reuse) > 0 {
		candidates, err := e.runningCandidates(ctx, a.Target)
		if err != nil {
			return w, plan, err
		}
		if discover {
			services, _ := w.Config["services"].(map[string]any)
			plan.Matches = serviceMatches(services, candidates)
			if len(services) > 0 && (len(plan.Matches) > 0 || len(w.Reuse) > 0) {
				plan.Clients = slices.Sorted(maps.Keys(services))
				return w, plan, nil
			}
		}
		if len(w.Reuse) > 0 {
			plan.Updated, err = applyReuse(w.Config, w.Reuse, candidates)
			if err != nil {
				return w, plan, err
			}
			plan.Reuse = w.Reuse
		}
	}
	if err = validateCompose(w.Config, info.DockerRootDir, e.root); err != nil {
		return w, plan, err
	}
	if a.Rollback && previous.Previous.Normalized && previous.Previous.ConfigHash != fingerprint(w.Config) {
		return w, plan, errors.New(msgRollbackChanged)
	}
	expected := previous.Storage
	if a.Rollback {
		expected = previous.Previous.Storage
	}
	w.Storage, err = e.storageFor(ctx, w.Config, expected)
	if err != nil {
		return w, plan, err
	}
	prior, _ := previous.Config["services"].(map[string]any)
	services := w.Config["services"].(map[string]any)
	var bindings []Binding
	for name, value := range services {
		svc := value.(map[string]any)
		item := servicePlan{Name: name, Image: fmt.Sprint(svc["image"]), Change: "create"}
		if old, ok := prior[name]; ok {
			item.Change = "update"
			if fingerprint(old) == fingerprint(svc) && (!a.Rollback || w.ImageIDs[item.Image] == previous.ImageIDs[item.Image]) {
				item.Change = "unchanged"
			}
		}
		mounts, _ := svc["volumes"].([]any)
		for _, value := range mounts {
			m, _ := value.(map[string]any)
			label := fmt.Sprint(m["target"])
			if src, ok := m["source"].(string); ok {
				label = src + " → " + label
			}
			item.Mounts = append(item.Mounts, label)
		}
		ports, _ := svc["ports"].([]any)
		for _, value := range ports {
			p, _ := value.(map[string]any)
			host, _ := p["host_ip"].(string)
			protocol, _ := p["protocol"].(string)
			target := fmt.Sprint(p["target"])
			published := fmt.Sprint(p["published"])
			label := target + "/" + protocol
			if p["published"] != nil {
				label = published + " → " + label
				if host != "" {
					label = host + ":" + label
				}
				if number, err := strconv.Atoi(published); err == nil && number > 0 {
					container, _ := strconv.Atoi(target)
					b := Binding{host, container, number, protocol}
					for _, other := range bindings {
						if other.Published == number && other.Protocol == protocol && overlap(host, other.Host) {
							return w, plan, fmt.Errorf(msgPortRepeated, number, protocol)
						}
					}
					bindings = append(bindings, b)
					for _, c := range existing {
						if c.State != "running" || c.Labels["com.docker.compose.project"] == a.Target {
							continue
						}
						for _, used := range c.Ports {
							if used.PublicPort == number && used.Type == protocol && overlap(host, used.IP) {
								owner := c.ID
								if len(c.Names) > 0 {
									owner = strings.TrimPrefix(c.Names[0], "/")
								}
								return w, plan, fmt.Errorf("%s: %s (%s)", name, fmt.Sprintf(msgPortInUse, number, protocol), owner)
							}
						}
					}
					if !ownsBinding(existing, a.Target, b) && (protocol == "tcp" || protocol == "udp") && portTaken(host, number, protocol) {
						return w, plan, fmt.Errorf("%s: %w", name, fmt.Errorf(msgPortInUse, number, protocol))
					}
				}
			}
			item.Ports = append(item.Ports, label)
		}
		plan.Services = append(plan.Services, item)
	}
	for name := range prior {
		if _, ok := services[name]; !ok {
			plan.Services = append(plan.Services, servicePlan{Name: name, Change: "orphan"})
		}
	}
	imageServices := services
	if a.Rollback {
		imageServices, err = pinnedServices(services, w.ImageIDs)
		if err != nil {
			return w, plan, err
		}
	}
	plan.Images, err = e.inspectProjectImages(ctx, imageServices, Platform{OS: info.OSType, Architecture: archName(info.Architecture)})
	if err != nil {
		return w, plan, err
	}
	changed := map[string]bool{}
	for i, image := range plan.Images {
		refresh := a.Refresh && !strings.HasPrefix(image.Reference, "sha256:") && !strings.Contains(image.Reference, "@") && image.Status == "compatible"
		if refresh {
			plan.Images[i].Status = "refresh"
		}
		changed[image.Reference] = refresh || image.ID != previous.ImageIDs[image.Reference]
	}
	for i, service := range plan.Services {
		if !a.Rollback && service.Change == "unchanged" && changed[service.Image] {
			plan.Services[i].Change = "update"
		}
	}
	reconcileServices(&plan, a.Target, services, existing)
	plan.Token = fingerprint([]any{w, a.Target, revision, plan.Images, plan.Services, plan.ContainerIDs, a.Rollback, a.Refresh})
	return w, plan, nil
}

func (e *Engine) applyProject(ctx context.Context, a Action) error {
	a.Discover = false
	e.stage(a.ID, "Validating Compose")
	w, plan, err := e.prepareProject(ctx, a)
	if err != nil {
		return err
	}
	if a.Action != "image.create" && plan.Token != a.Plan {
		return errors.New(msgPlanChanged)
	}
	ids, err := e.resolveProjectImages(ctx, a.ID, plan.Images)
	if err != nil {
		return err
	}
	if !a.Rollback {
		w.ImageIDs = ids
	}
	dir := filepath.Join(e.root, "projects", a.Target)
	prior, revision, err := readProject(dir)
	if err != nil && !os.IsNotExist(err) {
		return err
	}
	if revision != a.Revision {
		return errors.New(msgProjectChanged)
	}
	recoverPins(&prior)
	w.Previous = previousRevision(prior, w)
	var observed []Container
	if err = e.docker.Call(ctx, "GET", "/containers/json?all=1", nil, &observed); err != nil {
		return err
	}
	idsNow, err := projectMembers(a.Target, w.ProjectID, revision, observed)
	if err != nil {
		return err
	}
	if !slices.Equal(idsNow, plan.ContainerIDs) {
		return errors.New(msgPlanChanged)
	}
	e.stage(a.ID, "Starting services from local images")
	return e.launchWorkspace(ctx, a.Target, w)
}

const (
	msgNoPrevious      = "No previous deployment is available for this project."
	msgRollbackChanged = "The previous deployment no longer resolves to the same configuration. Review the project before starting it."
	msgMissingPin      = "The project is missing an image ID. Review its images in the Compose editor."
)

// Keep one rollback point. A failed launch or a retry must not replace the
// last working release with a configuration that has never started.
func previousRevision(prior, next savedWorkspace) *workspaceRevision {
	if prior.Pending || len(prior.ImageIDs) == 0 {
		return prior.Previous
	}
	if fingerprint(prior.projectDraft) == fingerprint(next.projectDraft) && maps.Equal(prior.ImageIDs, next.ImageIDs) && fingerprint(prior.Config) == fingerprint(next.Config) {
		return prior.Previous
	}
	return &workspaceRevision{projectDraft: prior.projectDraft, ImageIDs: prior.ImageIDs, ConfigHash: fingerprint(prior.Config), Normalized: true, Storage: prior.Storage, Form: prior.Form}
}

func pinnedServices(services map[string]any, ids map[string]string) (map[string]any, error) {
	if len(services) == 0 {
		return nil, errors.New(msgMissingPin)
	}
	pinned := make(map[string]any, len(services))
	for name, value := range services {
		svc, ok := value.(map[string]any)
		ref, _ := svc["image"].(string)
		id := ids[ref]
		if !ok || ref == "" || len(id) != 71 || !strings.HasPrefix(id, "sha256:") || !hashRE.MatchString(id) {
			return nil, errors.New(msgMissingPin)
		}
		pinned[name] = map[string]any{"image": id, "platform": svc["platform"]}
	}
	return pinned, nil
}
func (e *Engine) launchWorkspace(ctx context.Context, name string, w savedWorkspace) error {
	if err := e.checkReuse(ctx, name, w.Reuse); err != nil {
		return err
	}
	path := filepath.Join(e.root, "projects", name, "workspace.json")
	if w.ProjectID == "" {
		var id [16]byte
		if _, err := rand.Read(id[:]); err != nil {
			return err
		}
		w.ProjectID = hex.EncodeToString(id[:])
	}
	storage, err := e.storageFor(ctx, w.Config, w.Storage)
	if err != nil {
		return err
	}
	w.Storage = storage
	w.Pending = true
	if err = os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		return err
	}
	if err := saveWorkspace(path, w); err != nil {
		return err
	}
	if err := e.compose(ctx, name, "up", "-d", "--wait", "--wait-timeout", "120"); err != nil {
		return err
	}
	if err = e.checkReuse(ctx, name, w.Reuse); err != nil {
		return err
	}
	w.Pending = false
	w.CreationID = ""
	if err := saveWorkspace(path, w); err != nil {
		return err
	}
	// The committed workspace supersedes any legacy marker, even if cleanup fails.
	_ = os.Remove(filepath.Join(filepath.Dir(path), "pending-create.json"))
	return nil
}

// Compose interpolates string values again when loading the resolved runtime document.
func literalConfig(value any) any { return replaceDollars(value, "$", "$$") }

func replaceDollars(value any, from, to string) any {
	switch v := value.(type) {
	case string:
		return strings.ReplaceAll(v, from, to)
	case map[string]any:
		for k, entry := range v {
			v[k] = replaceDollars(entry, from, to)
		}
	case []any:
		for i, entry := range v {
			v[i] = replaceDollars(entry, from, to)
		}
	}
	return value
}
