package engine

import (
	"context"
	"errors"
	"net/url"
	"strings"

	"github.com/distribution/reference"
)

type imageResolution struct {
	Reference string         `json:"reference"`
	ID        string         `json:"id,omitempty"`
	Platform  *PlatformCheck `json:"platformCheck,omitempty"`
}

func normalizeImage(input string) (string, error) {
	invalid := errors.New(msgImageReference)
	s := strings.TrimSpace(input)
	s = strings.TrimSpace(strings.TrimPrefix(s, "docker pull "))
	if strings.Contains(s, "://") {
		u, err := url.Parse(s)
		if err != nil || (u.Scheme != "https" && u.Scheme != "http") || u.User != nil || u.Hostname() == "" || u.RawQuery != "" || u.ForceQuery || u.Fragment != "" || u.RawPath != "" || strings.ContainsAny(s, "?#%") {
			return "", invalid
		}
		path := strings.TrimSuffix(strings.TrimPrefix(u.Path, "/"), "/")
		host := strings.ToLower(u.Host)
		if host == "hub.docker.com" {
			switch {
			case strings.HasPrefix(path, "_/"):
				path = "library/" + strings.TrimPrefix(path, "_/")
			case strings.HasPrefix(path, "r/"):
				path = strings.TrimPrefix(path, "r/")
			default:
				return "", invalid
			}
			if strings.Count(path, "/") != 1 {
				return "", invalid
			}
			host = "docker.io"
		}
		if path == "" || (host != "localhost" && !strings.ContainsAny(host, ".:")) {
			return "", invalid
		}
		s = host + "/" + path
	}
	if validImage(s) != nil {
		return "", invalid
	}
	if strings.HasPrefix(s, "sha256:") {
		if len(s) != 71 || !hashRE.MatchString(s) {
			return "", invalid
		}
		return s, nil
	}
	named, err := reference.ParseNormalizedNamed(s)
	if err != nil {
		return "", invalid
	}
	return reference.TagNameOnly(named).String(), nil
}

func (e *Engine) resolveImage(ctx context.Context, input string) (imageResolution, error) {
	ref, err := normalizeImage(input)
	if err != nil {
		return imageResolution{}, err
	}
	result := imageResolution{Reference: ref}
	host, err := e.docker.HostPlatform(ctx)
	if err != nil {
		return result, err
	}
	local, err := e.docker.planImage(ctx, ref, host)
	if err != nil {
		return result, err
	}
	if local.Status == "unavailable" {
		return result, errors.New(msgImageUnavailable)
	}
	if local.Status != "missing" {
		if local.ID == "" {
			return result, errors.New(msgImageUnavailable)
		}
		result.ID = local.ID
		result.Platform = &PlatformCheck{Host: host, Status: local.Status, Platforms: []Platform{}}
	}
	return result, nil
}

func (e *Engine) ensureLocalImage(ctx context.Context, a Action) error {
	resolved, err := e.resolveImage(ctx, a.Image)
	if err != nil {
		return err
	}
	if resolved.ID != "" {
		if resolved.Platform.Status != "compatible" {
			return errors.New(msgImageIncompatible)
		}
		return nil
	}
	_, err = e.resolveProjectImages(ctx, a.ID, []planImage{{Reference: resolved.Reference, Status: "missing"}})
	return err
}
