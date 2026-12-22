package engine

import (
	"context"
	"encoding/json"
	"fmt"
	"maps"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestImageInput(t *testing.T) {
	digest := "sha256:" + strings.Repeat("a", 64)
	for input, want := range map[string]string{
		" nginx ":                                       "docker.io/library/nginx:latest",
		"docker pull nginx:alpine":                      "docker.io/library/nginx:alpine",
		"https://hub.docker.com/_/redis/":               "docker.io/library/redis:latest",
		"https://hub.docker.com/r/owner/app":            "docker.io/owner/app:latest",
		"team/web:1.2":                                  "docker.io/team/web:1.2",
		"https://registry.example.org:5000/group/app:2": "registry.example.org:5000/group/app:2",
		"localhost:5050/web":                            "localhost:5050/web:latest",
		"ghcr.io/example/app@" + digest:                 "ghcr.io/example/app@" + digest,
		digest:                                          digest,
	} {
		if got, err := normalizeImage(input); err != nil || got != want {
			t.Errorf("%q => %q, %v", input, got, err)
		}
	}
	for _, input := range []string{"", "sha256:abc", "https://hub.docker.com/search", "https://registry.com/web?x=1", "https://registry.com/../app", "https://user@registry.com/web", "ftp://images.example/web", "nginx:", "docker pull --all-tags nginx", "Docker File", "nginx@sha256:abc"} {
		if _, err := normalizeImage(input); err == nil {
			t.Errorf("accepted %q", input)
		}
	}
}

func TestImageResolutionReusesLocalReference(t *testing.T) {
	docker := maps.Clone(compatibleDocker)
	docker["/images/docker.io/library/nginx:latest/json"] = docker["/images/nginx/json"]
	e := stubEngine(t, docker)
	ctx := context.Background()
	found, err := e.resolveImage(ctx, "nginx")
	if err != nil || found.ID != "sha256:abc" || found.Platform.Status != "compatible" {
		t.Fatal(found, err)
	}
	missing, err := e.resolveImage(ctx, "registry.example/team/web")
	if err != nil || missing.ID != "" || missing.Reference != "registry.example/team/web:latest" {
		t.Fatal(missing, err)
	}
	if err = e.ensureLocalImage(ctx, Action{Image: "https://hub.docker.com/_/nginx"}); err != nil {
		t.Fatal(err)
	}
}

func TestProjectReconciliation(t *testing.T) {
	c := func(name string) Container {
		return Container{Labels: map[string]string{composeProject: "qa", composeService: name}}
	}
	one := c("web")
	one.Labels["com.docker.compose.oneoff"] = "True"
	restored := c("db")
	restored.Labels[restoredLabel] = "true"
	observed := []Container{c("web"), one, restored, c("stale")}
	if checkOwnership("qa", "", observed) == nil {
		t.Fatal("restored copy can be targeted")
	}
	legacy := c("web")
	legacy.Names = []string{"/restored-qa-web-1-12345678"}
	if checkOwnership("qa", "", []Container{legacy}) == nil {
		t.Fatal("legacy restore can be targeted")
	}
	services := map[string]any{"db": map[string]any{}, "web": map[string]any{"deploy": map[string]any{"replicas": 2}}}
	plan := projectPlan{Services: []servicePlan{{Name: "web", Change: "unchanged"}, {Name: "db", Change: "unchanged"}}}
	reconcileServices(&plan, "qa", services, observed)
	if len(plan.Services) != 3 || plan.Services[0].Change != "repair" || plan.Services[1].Name != "stale" || plan.Services[1].Change != "orphan" || plan.Services[2].Change != "repair" {
		t.Fatal(plan.Services)
	}
}

func TestContainerStatusAndMissingVariables(t *testing.T) {
	e := stubEngine(t, dockerStub{"/containers/test/json": `{"State":{"ExitCode":137,"OOMKilled":true}}`})
	var c Container
	if err := json.Unmarshal([]byte(`{"Id":"test","Health":{"Status":"unhealthy"},"State":"running","Status":"Up 30s (unhealthy)"}`), &c); err != nil {
		t.Fatal(err)
	}
	e.containerStatus(context.Background(), &c)
	if c.HealthStatus != "unhealthy" {
		t.Fatal(c)
	}
	c.State = "exited"
	e.containerStatus(context.Background(), &c)
	if !c.OOMKilled || c.ExitCode == nil || *c.ExitCode != 137 {
		t.Fatal(c)
	}
	if got := strings.Join(missingVariables(`msg="The \"PORT\" variable is not set." The "NAME" variable is not set. The "PORT" variable is not set.`), ","); got != "NAME,PORT" {
		t.Fatal(got)
	}
}

func recoveryEngine(t *testing.T) (*Engine, string, Action) {
	t.Helper()
	docker := maps.Clone(compatibleDocker)
	id := "sha256:" + strings.Repeat("a", 64)
	docker["/info"] = `{"OSType":"linux","Architecture":"x86_64","DockerRootDir":"/var/lib/docker"}`
	docker["/images/"+id+"/json"] = `{"Id":"` + id + `","Os":"linux","Architecture":"amd64"}`
	e := stubEngine(t, docker)
	bin := t.TempDir()
	fail := filepath.Join(bin, "fail")
	script := fmt.Sprintf(`#!/bin/sh
case " $* " in
 *' config '*) cat compose.yaml;;
 *) test ! -f '%s';;
esac
`, fail)
	if err := os.WriteFile(filepath.Join(bin, "docker"), []byte(script), 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin+":"+os.Getenv("PATH"))
	return e, fail, Action{ID: "create-001", Action: "image.create", Target: "example", Image: id, Environment: map[string]string{"PRICE": "$12"}}
}

func TestRetryOwnershipEndsAfterProjectStart(t *testing.T) {
	e, fail, a := recoveryEngine(t)
	ctx := context.Background()
	if err := os.WriteFile(fail, nil, 0600); err != nil {
		t.Fatal(err)
	}
	if err := e.saveProject(ctx, a); err == nil {
		t.Fatal("expected interrupted launch")
	}
	dir := filepath.Join(e.root, "projects", a.Target)
	w, rev, err := readProject(dir)
	if err != nil || !w.Pending || !w.Form || w.CreationID != a.ID || w.ProjectID == "" {
		t.Fatal(w, err)
	}
	other := a
	other.ID = "other-001"
	if err = e.saveProject(ctx, other); err == nil {
		t.Fatal("unrelated creation overwrote a pending project")
	}
	other.RetryID = a.ID
	if !allowedRetry(dir, other) {
		t.Fatal("owner cannot retry")
	}
	if err = os.Remove(fail); err != nil {
		t.Fatal(err)
	}
	projects, err := e.inventory(nil)
	if err != nil || len(projects) != 1 || projects[0].Editor == "compose" || !projects[0].Pending {
		t.Fatal(projects, err)
	}
	if err = e.lifecycle(ctx, Action{Action: "project.restart", Revision: rev, Target: a.Target}); err == nil {
		t.Fatal("restart skipped recovery of a pending creation")
	}
	if err = e.lifecycle(ctx, Action{Action: "project.start", Revision: rev, Target: a.Target}); err != nil {
		t.Fatal(err)
	}
	after, _, err := readProject(dir)
	if err != nil || after.ProjectID != w.ProjectID || after.Pending || after.CreationID != "" || allowedRetry(dir, other) {
		t.Fatal(after, err)
	}
	if err = e.saveProject(ctx, other); err == nil {
		t.Fatal("existing project overwritten after successful start")
	}
	if err = e.lifecycle(ctx, Action{Action: "project.remove", Revision: rev, Target: a.Target}); err == nil {
		t.Fatal("stale remove")
	}
}

func TestFormSaveFailureAndRollback(t *testing.T) {
	e, fail, a := recoveryEngine(t)
	ctx := context.Background()
	if err := e.saveProject(ctx, a); err != nil {
		t.Fatal(err)
	}
	dir := filepath.Join(e.root, "projects", a.Target)
	original, rev, err := readProject(dir)
	if err != nil || !strings.Contains(original.Compose, "$$12") {
		t.Fatal(original, err)
	}
	edit := Action{ID: "save-001", Action: "project.save", Target: a.Target, Revision: rev, Compose: strings.ReplaceAll(original.Compose, "$$12", "$$25")}
	_, plan, err := e.prepareProject(ctx, edit)
	if err != nil {
		t.Fatal(err)
	}
	if err = e.applyProject(ctx, edit); err == nil {
		t.Fatal("missing review")
	}
	edit.Plan = plan.Token
	if err = os.WriteFile(fail, nil, 0600); err != nil {
		t.Fatal(err)
	}
	if err = e.applyProject(ctx, edit); err == nil {
		t.Fatal("expected failed launch")
	}
	current, nextRev, err := readProject(dir)
	if err != nil || !current.Pending || current.Previous == nil || current.Previous.Compose != original.Compose || nextRev == rev {
		t.Fatal(current, err)
	}
	if err = os.Remove(fail); err != nil {
		t.Fatal(err)
	}
	if err = e.applyProject(ctx, edit); err == nil {
		t.Fatal("stale second tab")
	}
	restore := Action{ID: "restore-001", Action: "project.apply", Target: a.Target, Revision: nextRev, Rollback: true}
	_, plan, err = e.prepareProject(ctx, restore)
	if err != nil {
		t.Fatal(err)
	}
	restore.Plan = plan.Token
	if err = e.applyProject(ctx, restore); err != nil {
		t.Fatal(err)
	}
	restored, _, err := readProject(dir)
	if err != nil || restored.Pending || !restored.Form || restored.ProjectID != original.ProjectID || restored.Compose != original.Compose {
		t.Fatal(restored, err)
	}
	data, err := os.ReadFile(filepath.Join(dir, "runtime.compose.json"))
	if err != nil || !strings.Contains(string(data), original.ProjectID) || !strings.Contains(string(data), `"$$12"`) {
		t.Fatal(string(data), err)
	}
}

func TestRefuseChangedOrDisconnectedStorage(t *testing.T) {
	e, _, a := recoveryEngine(t)
	ctx := context.Background()
	path := t.TempDir()
	device := storageIdentity{Target: path, UUID: "original", FSType: "ext4", FSRoot: "/"}
	e.identify = func(context.Context, string) (storageIdentity, error) { return device, nil }
	a.Mounts = []Mount{{Source: path, Target: "/data"}}
	if err := e.saveProject(ctx, a); err != nil {
		t.Fatal(err)
	}
	dir := filepath.Join(e.root, "projects", a.Target)
	data, err := os.ReadFile(filepath.Join(dir, "runtime.compose.json"))
	if err != nil || !strings.Contains(strings.ReplaceAll(string(data), " ", ""), `"create_host_path":false`) {
		t.Fatal(string(data), err)
	}
	_, rev, err := readProject(dir)
	if err != nil {
		t.Fatal(err)
	}
	device.UUID = "replacement"
	if err = e.checkEngineLaunch(ctx); err == nil {
		t.Fatal("engine launch accepted a replacement volume")
	}
	for _, op := range []string{"project.start", "project.restart"} {
		if err = e.lifecycle(ctx, Action{Target: a.Target, Action: op, Revision: rev}); err == nil || !strings.Contains(err.Error(), path) {
			t.Fatal(op, err)
		}
	}
	device.UUID = "original"
	if err = os.Remove(path); err != nil {
		t.Fatal(err)
	}
	if err = e.lifecycle(ctx, Action{Target: a.Target, Action: "project.start", Revision: rev}); err == nil {
		t.Fatal("missing bind accepted")
	}
}

func TestPersistedOperationIdentity(t *testing.T) {
	e := stubEngine(t, nil)
	if err := e.persistJobs([]Job{{ID: "request-01", Digest: "digest", Hidden: true, Status: "failed"}}); err != nil {
		t.Fatal(err)
	}
	restored, err := Open(e.root)
	if err != nil {
		t.Fatal(err)
	}
	if _, ok, err := restored.admit("request-01", "digest"); err != nil || !ok {
		t.Fatal(ok, err)
	}
	if _, _, err := restored.admit("request-01", "different"); err == nil {
		t.Fatal("conflicting retry accepted")
	}
	data, _ := json.Marshal(restored.jobs)
	if strings.Contains(string(data), "digest") {
		t.Fatal("request digest exposed")
	}
}
