package engine

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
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

func (e *Engine) verifyStorage(ctx context.Context, saved storageSet) error {
	for path, expected := range saved {
		current, err := e.storageIdentity(ctx, path)
		if err != nil {
			return err
		}
		if current != expected {
			return fmt.Errorf(msgStorageChanged, path)
		}
	}
	return nil
}

// Docker can restart applications as soon as the daemon starts.
func (e *Engine) checkEngineLaunch(ctx context.Context) error {
	root := filepath.Join(e.root, "projects")
	entries, err := os.ReadDir(root)
	if err != nil {
		return err
	}
	for _, entry := range entries {
		if !entry.IsDir() || !nameRE.MatchString(entry.Name()) {
			continue
		}
		w, _, err := readProject(filepath.Join(root, entry.Name()))
		if err != nil {
			return errors.New(msgProjectUnreadable)
		}
		if _, err = e.storageFor(ctx, w.Config, w.Storage); err != nil {
			return err
		}
		if w.Pending && w.Previous != nil {
			if err = e.verifyStorage(ctx, w.Previous.Storage); err != nil {
				return err
			}
		}
	}
	return nil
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
		Mounts []struct{ Type, Source string }
	}
	if err := e.docker.Call(ctx, "GET", "/containers/"+id+"/json", nil, &c); err != nil {
		return err
	}
	var saved, prior storageSet
	name := c.Config.Labels[composeProject]
	if nameRE.MatchString(name) && c.Config.Labels[restoredLabel] != "true" {
		w, _, err := readProject(filepath.Join(e.root, "projects", name))
		if err != nil && !os.IsNotExist(err) {
			return err
		}
		if err == nil {
			if err = checkOwnership(name, w.ProjectID, []Container{{Labels: c.Config.Labels}}); err != nil {
				return err
			}
			saved = w.Storage
			if w.Pending && w.Previous != nil {
				prior = w.Previous.Storage
			}
		}
	}
	for _, m := range c.Mounts {
		if m.Type != "bind" {
			continue
		}
		identity, err := e.storageIdentity(ctx, m.Source)
		if err != nil {
			return err
		}
		old, ok := saved[m.Source]
		if !ok {
			old, ok = prior[m.Source]
		}
		if ok && old != identity {
			return fmt.Errorf(msgStorageChanged, m.Source)
		}
	}
	return nil
}
