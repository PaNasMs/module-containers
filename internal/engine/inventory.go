package engine

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
)

const (
	composeProject       = "com.docker.compose.project"
	composeService       = "com.docker.compose.service"
	projectLabel         = "com.panasms.project-id"
	restoredLabel        = "com.panasms.restored"
	msgProjectChanged    = "The project changed. Refresh the list and review the project again."
	msgIdentityConflict  = "Another container uses this project's name. Check the project and restored copies before continuing."
	msgProjectUnreadable = "Cannot read the saved configuration. Check the project files before continuing."
)

type serviceSummary struct {
	Name     string `json:"name"`
	Replicas int    `json:"replicas"`
}
type projectSummary struct {
	Name      string           `json:"name"`
	Editor    string           `json:"editor,omitempty"`
	Services  []serviceSummary `json:"services,omitempty"`
	Pending   bool             `json:"pending,omitempty"`
	Problem   string           `json:"problem,omitempty"`
	ProjectID string           `json:"projectId,omitempty"`
	Revision  string           `json:"revision,omitempty"`
}

func replicas(svc map[string]any) int {
	value := svc["scale"]
	if deploy, ok := svc["deploy"].(map[string]any); ok && deploy["replicas"] != nil {
		value = deploy["replicas"]
	}
	if count, err := strconv.Atoi(fmt.Sprint(value)); err == nil && count >= 0 {
		return count
	}
	return 1
}
func serviceSummaries(cfg map[string]any) []serviceSummary {
	services, _ := cfg["services"].(map[string]any)
	out := make([]serviceSummary, 0, len(services))
	for name, entry := range services {
		svc, ok := entry.(map[string]any)
		if !ok {
			return nil
		}
		out = append(out, serviceSummary{name, replicas(svc)})
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out
}

var oldRestoreName = regexp.MustCompile(`^restored-.+-[a-fA-F0-9]{8}$`)

func checkOwnership(name, id string, containers []Container) error {
	for _, c := range containers {
		if c.Labels[composeProject] != name {
			continue
		}
		other := c.Labels[projectLabel]
		legacy := other == "" && oldRestoreName.MatchString(strings.TrimPrefix(firstName(c), "/"))
		if strings.EqualFold(c.Labels[restoredLabel], "true") || (other != "" && other != id) || legacy {
			return errors.New(msgIdentityConflict)
		}
	}
	return nil
}
func firstName(c Container) string {
	if len(c.Names) > 0 {
		return c.Names[0]
	}
	return c.ID
}
func (e *Engine) inventory(containers []Container) ([]projectSummary, error) {
	entries, err := os.ReadDir(filepath.Join(e.root, "projects"))
	if err != nil {
		return nil, err
	}
	projects := []projectSummary{}
	for _, v := range entries {
		if !v.IsDir() || strings.HasPrefix(v.Name(), ".") {
			continue
		}
		dir := filepath.Join(e.root, "projects", v.Name())
		w, rev, err := readProject(dir)
		p := projectSummary{Name: v.Name(), Revision: rev, ProjectID: w.ProjectID, Pending: w.Pending || retryableCreate(dir), Services: serviceSummaries(w.Config)}
		if _, statErr := os.Stat(filepath.Join(dir, "workspace.json")); statErr == nil {
			p.Editor = "compose"
		}
		if err != nil || !nameRE.MatchString(v.Name()) || len(p.Services) == 0 {
			p.Problem = msgProjectUnreadable
		} else if err = checkOwnership(p.Name, w.ProjectID, containers); err != nil {
			p.Problem = err.Error()
		}
		projects = append(projects, p)
	}
	return projects, nil
}
func oneOff(c Container) bool {
	return strings.EqualFold(c.Labels["com.docker.compose.oneoff"], "true")
}

func reconcileServices(plan *projectPlan, project string, services map[string]any, containers []Container) {
	actual := map[string]int{}
	for _, c := range containers {
		if c.Labels[composeProject] == project && !oneOff(c) && c.Labels[restoredLabel] != "true" {
			if name := c.Labels[composeService]; name != "" {
				actual[name]++
			}
		}
	}
	for i, item := range plan.Services {
		if svc, ok := services[item.Name].(map[string]any); ok && item.Change == "unchanged" && actual[item.Name] != replicas(svc) {
			plan.Services[i].Change = "repair"
		}
		delete(actual, item.Name)
	}
	for name := range actual {
		plan.Services = append(plan.Services, servicePlan{Name: name, Change: "orphan"})
	}
	sort.Slice(plan.Services, func(i, j int) bool { return plan.Services[i].Name < plan.Services[j].Name })
}

func (e *Engine) containerStatus(ctx context.Context, c *Container) {
	if c.State == "running" {
		for _, s := range []string{"healthy", "unhealthy", "starting"} {
			if strings.Contains(c.Status, "("+s+")") || strings.Contains(c.Status, "(health: "+s+")") {
				c.HealthStatus = s
				break
			}
		}
	}
	if c.State != "exited" && c.State != "dead" && c.State != "restarting" {
		return
	}
	var inspect struct {
		State struct {
			ExitCode  *int
			OOMKilled bool
		}
	}
	if e.docker.Call(ctx, "GET", "/containers/"+c.ID+"/json", nil, &inspect) == nil {
		c.ExitCode = inspect.State.ExitCode
		c.OOMKilled = inspect.State.OOMKilled
	}
}
