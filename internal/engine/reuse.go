package engine

import (
	"context"
	"fmt"
	"maps"
	"regexp"
	"slices"
	"strings"

	"github.com/distribution/reference"
)

const (
	msgReuseHealth   = "The running container needs a passing health check for %s. Check depends_on or create a separate container."
	msgReuseGone     = "The container or network for %s changed or is unavailable. Check the project again."
	msgReuseConflict = "Cannot connect %s. Check the selected services, network names and dependencies or create a separate container."
)

type reuseBinding struct {
	Service     string   `json:"service"`
	ContainerID string   `json:"containerId"`
	Host        string   `json:"host"`
	Network     string   `json:"network"`
	NetworkID   string   `json:"networkId"`
	Clients     []string `json:"clients"`
}
type reuseCandidate struct {
	ContainerID string    `json:"containerId"`
	Host        string    `json:"host"`
	Image       string    `json:"image"`
	Networks    []Network `json:"networks"`
	Ports       []string  `json:"ports"`
	Healthy     bool      `json:"healthy"`
}
type reuseMatch struct {
	Service    string           `json:"service"`
	Image      string           `json:"image"`
	Candidates []reuseCandidate `json:"candidates"`
	Suggested  []string         `json:"suggested"`
}
type runningContainer struct {
	Container
	ImageID         string
	NetworkSettings struct {
		Networks map[string]struct{ NetworkID string }
	}
}

func imageFamily(ref string) string {
	if strings.HasPrefix(ref, "sha256:") || hashRE.MatchString(ref) {
		return ref
	}
	n, err := reference.ParseNormalizedNamed(ref)
	if err != nil {
		return ""
	}
	switch n.Name() {
	case "docker.io/library/mongo", "docker.io/mongodb/mongodb-community-server":
		return "docker.io/library/mongo"
	}
	return n.Name()
}

func (e *Engine) runningCandidates(ctx context.Context, project string) (map[string][]reuseCandidate, error) {
	var running []runningContainer
	if err := e.docker.Call(ctx, "GET", "/containers/json", nil, &running); err != nil {
		return nil, err
	}
	byFamily := map[string][]reuseCandidate{}
	if len(running) == 0 {
		return byFamily, nil
	}
	var networks []Network
	if err := e.docker.Call(ctx, "GET", "/networks", nil, &networks); err != nil {
		return nil, err
	}
	slices.SortFunc(networks, func(a, b Network) int { return strings.Compare(a.Name, b.Name) })
	counts := map[string]int{}
	for _, net := range networks {
		counts[net.Name]++
	}
	tags := map[string][]string{}
	for _, c := range running {
		if c.Image == c.ImageID || hashRE.MatchString(c.Image) {
			var images []Image
			if err := e.docker.Call(ctx, "GET", "/images/json", nil, &images); err != nil {
				return nil, err
			}
			for _, i := range images {
				tags[i.ID] = i.RepoTags
			}
			break
		}
	}
	for _, c := range running {
		host := strings.TrimPrefix(firstName(c.Container), "/")
		if c.State != "running" || c.Labels[composeProject] == project || oneOff(c.Container) || strings.EqualFold(c.Labels[restoredLabel], "true") || oldRestoreName.MatchString(host) {
			continue
		}
		e.containerStatus(ctx, &c.Container)
		if c.HealthStatus != "" && c.HealthStatus != "healthy" {
			continue
		}
		candidate := reuseCandidate{ContainerID: c.ID, Host: host, Healthy: c.HealthStatus == "healthy"}
		for _, n := range networks {
			if n.Driver == "bridge" && n.Name != "bridge" && counts[n.Name] == 1 && len(n.ID) == 64 && hashRE.MatchString(n.ID) && c.NetworkSettings.Networks[n.Name].NetworkID == n.ID {
				candidate.Networks = append(candidate.Networks, n)
			}
		}
		for _, p := range c.Ports {
			port := fmt.Sprintf("%d/%s", p.PrivatePort, p.Type)
			if !slices.Contains(candidate.Ports, port) {
				candidate.Ports = append(candidate.Ports, port)
			}
		}
		refs := []string{c.Image, c.ImageID}
		if c.Image == c.ImageID || hashRE.MatchString(c.Image) {
			refs = append(refs, tags[c.ImageID]...)
		}
		seen := map[string]bool{}
		for _, ref := range refs {
			family := imageFamily(ref)
			if family == "" || seen[family] {
				continue
			}
			seen[family] = true
			candidate.Image = ref
			byFamily[family] = append(byFamily[family], candidate)
		}
	}
	return byFamily, nil
}

// Only the hostname in a connection URI or a dedicated host field is eligible.
// Keep the original credentials, escaping, port and path byte for byte.
var uriKey = regexp.MustCompile(`(?i)(^|_)(url|uri|dsn|endpoint|connection_?string|host|address|addr|server)$`)
var hostKey = regexp.MustCompile(`(?i)(^|_)(host|hostname|server|addr|address|endpoint)$`)
var uriHost = regexp.MustCompile(`^[a-zA-Z][a-zA-Z0-9+.-]*://(?:[^/?#@]*@)?([^:/?#@,]+)(?::[0-9]+)?(?:[/?#]|$)`)

func replaceHost(key, value, service, host string) (string, bool) {
	if loc := uriHost.FindStringSubmatchIndex(value); loc != nil && uriKey.MatchString(key) && value[loc[2]:loc[3]] == service {
		return value[:loc[2]] + host + value[loc[3]:], true
	}
	if hostKey.MatchString(key) && (value == service || strings.HasPrefix(value, service+":")) {
		return host + value[len(service):], true
	}
	return value, false
}

func serviceMatches(services map[string]any, candidates map[string][]reuseCandidate) []reuseMatch {
	var matches []reuseMatch
	names := slices.Sorted(maps.Keys(services))
	for _, name := range names {
		svc, _ := services[name].(map[string]any)
		image, _ := svc["image"].(string)
		options := candidates[imageFamily(image)]
		if len(options) == 0 || replicas(svc) != 1 {
			continue
		}
		match := reuseMatch{Service: name, Image: image, Candidates: options}
		for _, client := range names {
			if client == name {
				continue
			}
			s, _ := services[client].(map[string]any)
			deps, _ := s["depends_on"].(map[string]any)
			_, found := deps[name]
			env, _ := s["environment"].(map[string]any)
			for key, v := range env {
				value, _ := v.(string)
				if _, ok := replaceHost(key, value, name, name); ok {
					found = true
					break
				}
			}
			if found {
				match.Suggested = append(match.Suggested, client)
			}
		}
		matches = append(matches, match)
	}
	return matches
}

func bindingTarget(options []reuseCandidate, b reuseBinding) (reuseCandidate, error) {
	for _, c := range options {
		if c.ContainerID == b.ContainerID && c.Host == b.Host {
			for _, n := range c.Networks {
				if n.ID == b.NetworkID && n.Name == b.Network && len(n.ID) == 64 {
					return c, nil
				}
			}
		}
	}
	return reuseCandidate{}, fmt.Errorf(msgReuseGone, b.Service)
}

func (e *Engine) checkReuse(ctx context.Context, project string, bindings []reuseBinding) error {
	if len(bindings) == 0 {
		return nil
	}
	candidates, err := e.runningCandidates(ctx, project)
	if err != nil {
		return err
	}
	for _, b := range bindings {
		found := false
		for _, options := range candidates {
			if _, err := bindingTarget(options, b); err == nil {
				found = true
				break
			}
		}
		if !found {
			return fmt.Errorf(msgReuseGone, b.Service)
		}
	}
	return nil
}

// Apply the choice only to Compose's resolved model. The source and .env remain editable.
func applyReuse(cfg map[string]any, bindings []reuseBinding, candidates map[string][]reuseCandidate) ([]string, error) {
	services, _ := cfg["services"].(map[string]any)
	networks, _ := cfg["networks"].(map[string]any)
	if networks == nil {
		networks = map[string]any{}
		cfg["networks"] = networks
	}
	var updated []string
	external := map[string]bool{}
	for _, b := range bindings {
		if external[b.Service] || b.Host != b.Service && services[b.Host] != nil {
			return nil, fmt.Errorf(msgReuseConflict, b.Service)
		}
		external[b.Service] = true
	}
	for _, b := range bindings {
		conflict := fmt.Errorf(msgReuseConflict, b.Service)
		target, _ := services[b.Service].(map[string]any)
		ref, _ := target["image"].(string)
		if ref == "" || replicas(target) != 1 || len(b.Clients) == 0 || len(b.Clients) >= len(services) {
			return nil, conflict
		}
		candidate, err := bindingTarget(candidates[imageFamily(ref)], b)
		if err != nil {
			return nil, err
		}
		netKey, err := reuseNetwork(networks, b)
		if err != nil {
			return nil, err
		}
		clients := map[string]bool{}
		for _, client := range b.Clients {
			if external[client] || services[client] == nil || clients[client] {
				return nil, conflict
			}
			clients[client] = true
		}
		for name, v := range services {
			if external[name] {
				continue
			}
			svc, _ := v.(map[string]any)
			keys, err := connectClient(svc, b, netKey, clients[name], candidate.Healthy)
			if err != nil {
				return nil, err
			}
			for _, key := range keys {
				updated = append(updated, name+"."+key)
			}
		}
		delete(services, b.Service)
	}
	pruneUnused(cfg, services, networks)
	slices.Sort(updated)
	return updated, nil
}

func reuseNetwork(networks map[string]any, b reuseBinding) (string, error) {
	conflict := fmt.Errorf(msgReuseConflict, b.Service)
	var existing string
	for k, v := range networks {
		network, _ := v.(map[string]any)
		if network["name"] != b.Network {
			continue
		}
		if network["external"] != true || existing != "" {
			return "", conflict
		}
		existing = k
	}
	if existing != "" {
		return existing, nil
	}
	key := "panasms_" + b.NetworkID[:12]
	if _, exists := networks[key]; exists {
		return "", conflict
	}
	networks[key] = map[string]any{"name": b.Network, "external": true}
	return key, nil
}

func connectClient(svc map[string]any, b reuseBinding, netKey string, selected, healthy bool) ([]string, error) {
	conflict := fmt.Errorf(msgReuseConflict, b.Service)
	deps, _ := svc["depends_on"].(map[string]any)
	if val, ok := deps[b.Service]; ok {
		dep, _ := val.(map[string]any)
		if !selected || dep["condition"] == "service_completed_successfully" {
			return nil, conflict
		}
		if dep["condition"] == "service_healthy" && !healthy {
			return nil, fmt.Errorf(msgReuseHealth, b.Service)
		}
		delete(deps, b.Service)
		if len(deps) == 0 {
			delete(svc, "depends_on")
		}
	}
	links, _ := svc["links"].([]any)
	for _, link := range links {
		if key, _, _ := strings.Cut(fmt.Sprint(link), ":"); key == b.Service {
			return nil, conflict
		}
	}
	var updated []string
	env, _ := svc["environment"].(map[string]any)
	for k, v := range env {
		value, ok := v.(string)
		if !ok {
			continue
		}
		replacement, matched := replaceHost(k, value, b.Service, b.Host)
		if !matched {
			continue
		}
		if !selected {
			return nil, conflict
		}
		if replacement != value {
			env[k] = replacement
			updated = append(updated, k)
		}
	}
	attached, ok := svc["networks"].(map[string]any)
	for key, network := range attached {
		if !selected && key != netKey {
			continue
		}
		endpoint, _ := network.(map[string]any)
		aliases, _ := endpoint["aliases"].([]any)
		for _, alias := range aliases {
			if strings.EqualFold(fmt.Sprint(alias), b.Host) {
				return nil, conflict
			}
		}
	}
	if !selected {
		return nil, nil
	}
	if !ok || svc["network_mode"] != nil || svc["container_name"] == b.Host {
		return nil, conflict
	}
	if extra, _ := svc["extra_hosts"].(map[string]any); extra[b.Host] != nil {
		return nil, conflict
	}
	if _, exists := attached[netKey]; !exists {
		attached[netKey] = nil
	}
	return updated, nil
}

// Do not create networks or named volumes used only by the omitted service.
func pruneUnused(cfg, services, networks map[string]any) {
	usedNetworks, usedVolumes := map[string]bool{}, map[string]bool{}
	for _, v := range services {
		svc, _ := v.(map[string]any)
		nets, _ := svc["networks"].(map[string]any)
		for n := range nets {
			usedNetworks[n] = true
		}
		mounts, _ := svc["volumes"].([]any)
		for _, m := range mounts {
			mount, _ := m.(map[string]any)
			if mount["type"] == "volume" {
				usedVolumes[fmt.Sprint(mount["source"])] = true
			}
		}
	}
	volumes, _ := cfg["volumes"].(map[string]any)
	for k := range volumes {
		if !usedVolumes[k] {
			delete(volumes, k)
		}
	}
	for k := range networks {
		if !usedNetworks[k] {
			delete(networks, k)
		}
	}
}
