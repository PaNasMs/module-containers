package engine

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

func TestReuseCandidates(t *testing.T) {
	id := "sha256:" + strings.Repeat("c", 64)
	netID := strings.Repeat("a", 64)
	candidates := []map[string]any{}
	for _, name := range []string{"database", "stopped", "app-owned", "copy", "oneoff", "starting", "unhealthy", "unrelated", "private", "no-network"} {
		labels := map[string]string{}
		status := "Up"
		state := "running"
		image := id
		switch name {
		case "stopped":
			state = "exited"
		case "app-owned":
			labels[composeProject] = "demo"
		case "copy":
			labels[restoredLabel] = "true"
		case "oneoff":
			labels["com.docker.compose.oneoff"] = "True"
		case "starting":
			status = "Up (health: starting)"
		case "unhealthy":
			status = "Up (unhealthy)"
		case "unrelated":
			image = "mongo-express"
		case "private":
			image = "registry.example.org/library/mongo:7"
		case "no-network":
			image = "mongo:7"
		}
		item := map[string]any{"Id": name, "Names": []string{"/" + name}, "Image": image, "ImageID": id, "Labels": labels, "Status": status, "State": state}
		if name != "no-network" {
			item["NetworkSettings"] = map[string]any{"Networks": map[string]any{"br": map[string]any{"NetworkID": netID}}}
		}
		candidates = append(candidates, item)
	}
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "GET" {
			t.Error("discovery wrote to Docker")
		}
		switch r.URL.Path {
		case "/networks":
			json.NewEncoder(w).Encode([]Network{{ID: netID, Name: "br", Driver: "bridge"}})
		case "/images/json":
			json.NewEncoder(w).Encode([]Image{{ID: id, RepoTags: []string{"mongodb/mongodb-community-server:latest", "mongodb/mongodb-community-server:8"}}})
		case "/containers/json":
			json.NewEncoder(w).Encode(candidates)
		default:
			t.Errorf("unexpected request %s", r.URL.Path)
		}
	}))
	defer api.Close()
	e := &Engine{docker: &Docker{Client: &http.Client{Transport: rewriteHost{api.URL}}}}
	found, err := e.runningCandidates(context.Background(), "demo")
	if err != nil {
		t.Fatal(err)
	}
	mongo := found[imageFamily("mongo:8")]
	if len(mongo) != 2 || mongo[0].Host != "database" || len(mongo[0].Networks) != 1 || mongo[1].Host != "no-network" || len(mongo[1].Networks) != 0 {
		t.Fatal(mongo)
	}
	if imageFamily("redis:7") != imageFamily("docker.io/library/redis:latest") || imageFamily("mongo:7") == imageFamily("registry.example.org/library/mongo:7") {
		t.Fatal("repository match")
	}
}

func TestReuseConfiguration(t *testing.T) {
	network := Network{ID: strings.Repeat("f", 64), Name: "shared", Driver: "bridge"}
	target := reuseCandidate{ContainerID: "external", Host: "db-nas", Networks: []Network{network}, Healthy: true}
	b := reuseBinding{Service: "db", Host: target.Host, ContainerID: target.ContainerID, Clients: []string{"api"}, Network: network.Name, NetworkID: network.ID}
	for _, tc := range []string{"ok", "stale", "network", "none", "other", "unknown", "self", "all", "links", "health", "done", "name", "unselected", "duplicate", "alias"} {
		t.Run(tc, func(t *testing.T) {
			binding, c := b, target
			env := map[string]any{"DB_HOST": "db", "MONGO_URL": "mongodb://db:pw@db:27017/db?authSource=db", "OTHER": "http://db.example/db", "PASSWORD": "db", "USER": "db"}
			deps := map[string]any{"db": map[string]any{"condition": "service_healthy"}, "helper": map[string]any{"condition": "service_started"}}
			api := map[string]any{"image": "app:1", "environment": env, "networks": map[string]any{"default": nil}, "depends_on": deps}
			services := map[string]any{"db": map[string]any{"image": "mongo:7", "ports": []any{"27017:27017"}}, "api": api, "helper": map[string]any{"image": "helper:1"}}
			cfg := map[string]any{"services": services, "networks": map[string]any{"default": map[string]any{"name": "demo_default"}}, "volumes": map[string]any{"unused": map[string]any{}}}
			switch tc {
			case "stale":
				binding.ContainerID = "other"
			case "network":
				binding.NetworkID = strings.Repeat("b", 64)
			case "none":
				binding.Clients = nil
			case "other":
				binding.Clients = []string{"helper"}
			case "unknown":
				binding.Clients = []string{"absent"}
			case "self":
				binding.Clients = []string{"db"}
			case "all":
				delete(services, "helper")
				delete(services, "api")
			case "links":
				api["links"] = []any{"db:linked"}
			case "health":
				c.Healthy = false
			case "done":
				deps["db"] = map[string]any{"condition": "service_completed_successfully"}
			case "name":
				api["container_name"] = b.Host
			case "unselected":
				api["network_mode"] = "none"
			case "alias":
				cfg["networks"].(map[string]any)["shared"] = map[string]any{"name": "shared", "external": true}
				services["helper"].(map[string]any)["networks"] = map[string]any{"shared": map[string]any{"aliases": []any{"db-nas"}}}
			case "duplicate":
				binding.Clients = []string{"api", "api"}
			}
			candidates := map[string][]reuseCandidate{imageFamily("mongo"): {c}}
			matches := serviceMatches(services, candidates)
			changed, err := applyReuse(cfg, []reuseBinding{binding}, candidates)
			if tc != "ok" {
				if err == nil {
					t.Fatal("accepted invalid mapping")
				}
				return
			}
			if err != nil || len(matches) != 1 || !slices.Equal(matches[0].Suggested, []string{"api"}) || !slices.Equal(changed, []string{"api.DB_HOST", "api.MONGO_URL"}) {
				t.Fatal(err, matches, changed)
			}
			if services["db"] != nil || len(services) != 2 || deps["db"] != nil || deps["helper"] == nil || len(api["networks"].(map[string]any)) != 2 || len(cfg["volumes"].(map[string]any)) != 0 || env["DB_HOST"] != "db-nas" || env["MONGO_URL"] != "mongodb://db:pw@db-nas:27017/db?authSource=db" || env["USER"] != "db" || env["PASSWORD"] != "db" {
				t.Fatal("service wiring", cfg)
			}
		})
	}
}

func TestInstalledReuse(t *testing.T) {
	if os.Getenv("PANASMS_COMPOSE_REUSE_QA") != "1" {
		t.Skip("requires disposable local Docker and alpine:latest")
	}
	e, err := Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()
	run := func(args ...string) string {
		t.Helper()
		c, stop := context.WithTimeout(context.Background(), 20*time.Second)
		defer stop()
		out, err := command(c, "", append([]string{"docker"}, args...)...)
		if err != nil {
			t.Fatal(args, err)
		}
		return strings.TrimSpace(out)
	}
	name := "reuse-" + fingerprint(e.root)[:12]
	network := name + "-db"
	host := name + "-external"
	image := run("image", "inspect", "--format", "{{.Id}}", "alpine:latest")
	netID := run("network", "create", "--internal", network)
	t.Cleanup(func() { run("network", "rm", netID) })
	id := run("run", "--pull", "never", "--network", network, "--name", host, "-d", image, "sh", "-c", "exec nc -ll -p 8080 -e echo connected")
	t.Cleanup(func() { run("rm", "-f", id) })
	a := Action{Action: "project.apply", Target: name, Discover: true, Compose: "services:\n  db:\n    image: alpine:latest\n    volumes: [data:/data]\n  client:\n    image: alpine:latest\n    command: [sleep, '180']\n    depends_on: [db]\n    environment:\n      DB_HOST: db\nvolumes:\n  data: {}\n"}
	_, discovery, err := e.prepareProject(ctx, a)
	if err != nil || discovery.Token != "" {
		t.Fatal(discovery, err)
	}
	for _, match := range discovery.Matches {
		if match.Service != "db" {
			continue
		}
		for _, c := range match.Candidates {
			if c.ContainerID == id && c.Host == host && len(c.Networks) == 1 && c.Networks[0].ID == netID {
				a.Reuse = []reuseBinding{{Service: "db", Host: host, ContainerID: id, Network: network, NetworkID: netID, Clients: match.Suggested}}
			}
		}
	}
	if len(a.Reuse) == 0 {
		t.Fatal("external container missing from suggestions")
	}
	a.Discover = false
	_, plan, err := e.prepareProject(ctx, a)
	if err != nil || len(plan.Services) != 1 || plan.Services[0].Name != "client" {
		t.Fatal(plan, err)
	}
	a.Plan = plan.Token
	dir := filepath.Join(e.root, "projects", name)
	t.Cleanup(func() {
		if _, err := os.Stat(filepath.Join(dir, "workspace.json")); err == nil {
			stopCtx, stop := context.WithTimeout(context.Background(), 25*time.Second)
			defer stop()
			if err := e.compose(stopCtx, name, "down", "--timeout", "1"); err != nil {
				t.Error(err)
			}
		}
	})
	if err = e.applyProject(ctx, a); err != nil {
		t.Fatal(err)
	}
	client := run("ps", "-q", "--filter", "label=com.docker.compose.project="+name)
	if client == "" || strings.Contains(client, "\n") {
		t.Fatal("expected only the client")
	}
	if got := run("exec", client, "sh", "-c", `nc -w 5 "$DB_HOST" 8080`); got != "connected" {
		t.Fatal(got)
	}
	w, rev, err := readProject(dir)
	if err != nil || len(w.Reuse) != 1 || w.Compose != a.Compose {
		t.Fatal("saved source or binding missing", err)
	}
	run("stop", "-t", "1", id)
	if err = e.checkContainerLaunch(ctx, client); err == nil || err.Error() != fmt.Sprintf(msgReuseGone, "db") {
		t.Fatal("individual client skipped dependency check", err)
	}
	if err = e.lifecycle(ctx, Action{Target: name, Revision: rev, Action: "project.restart"}); err == nil || err.Error() != fmt.Sprintf(msgReuseGone, "db") {
		t.Fatal("did not reject stopped external service", err)
	}
	run("start", id)
	if err = e.lifecycle(ctx, Action{ID: name, Target: name, Revision: rev, Action: "project.remove"}); err != nil {
		t.Fatal(err)
	}
	if run("inspect", "--format", "{{.State.Running}}", id) != "true" {
		t.Fatal("project removal touched the external container")
	}
}

func TestReuseWorkspaceFormat(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "workspace.json")
	binding := reuseBinding{Host: "nas-db", Service: "db", Clients: []string{"api"}}
	for _, phase := range []string{"active", "previous", "plain"} {
		w := savedWorkspace{projectDraft: projectDraft{Compose: "services: {}"}}
		if phase == "active" {
			w.Reuse = []reuseBinding{binding}
		}
		if phase == "previous" {
			w.Previous = &workspaceRevision{projectDraft: projectDraft{Reuse: []reuseBinding{binding}}}
		}
		if err := saveWorkspace(path, w); err != nil {
			t.Fatal(err)
		}
		data, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		var old struct {
			Compose string `json:"compose"`
		}
		if (json.Unmarshal(data, &old) == nil) != (phase == "plain") {
			t.Fatalf("incorrect legacy access for %s", phase)
		}
		current, _, err := readProject(dir)
		if err != nil || fingerprint(current) != fingerprint(w) {
			t.Fatal(phase, err, current)
		}
	}
}
