// Command publish-image publishes the checked-out commit under the workflow's
// repository-wide release lock. Only the publish command writes tags.
package main

import (
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
)

type runner interface {
	output(args ...string) (string, error)
	run(args ...string) error
}

type commands struct{}

func (commands) output(args ...string) (string, error) {
	b, err := exec.Command(args[0], args[1:]...).Output()
	if err != nil {
		return "", fmt.Errorf("%s %s: %w", args[0], args[1], err)
	}
	return strings.TrimSpace(string(b)), nil
}

func (commands) run(args ...string) error {
	cmd := exec.Command(args[0], args[1:]...)
	cmd.Stdout, cmd.Stderr = os.Stdout, os.Stderr
	if err := cmd.Run(); err != nil {
		return fmt.Errorf("%s %s: %w", args[0], args[1], err)
	}
	return nil
}

func appendOutput(path string, line string) error {
	f, err := os.OpenFile(path, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	_, err = fmt.Fprintln(f, line)
	if closeErr := f.Close(); err == nil {
		err = closeErr
	}
	return err
}
func execute(args []string) error {
	if len(args) != 1 {
		return fmt.Errorf("usage: publish-image plan|publish")
	}
	r := &registry{cmd: commands{}, image: os.Getenv("DOCKERHUB_IMAGE")}
	sha := os.Getenv("GITHUB_SHA")
	switch args[0] {
	case "plan":
		p, err := r.selectPlan(sha, os.Getenv("REBUILD_ALL") == "true", os.Getenv("PUBLISH") != "true")
		if err != nil {
			return err
		}
		data, _ := json.Marshal(p)
		if err = appendOutput(os.Getenv("GITHUB_OUTPUT"), "plan="+string(data)); err != nil {
			return err
		}
		for _, s := range services {
			item := p.Images[s]
			action := "build"
			if item.Digest != "" {
				action = "reuse"
			}
			line := fmt.Sprintf("%s %s %s %s", s, action, item.SHA, item.Digest)
			fmt.Println(line)
			if err = appendOutput(os.Getenv("GITHUB_STEP_SUMMARY"), "- "+line); err != nil {
				return err
			}
		}
		return nil
	case "publish":
		var p plan
		if err := json.Unmarshal([]byte(os.Getenv("IMAGE_PLAN")), &p); err != nil {
			return err
		}
		temp := os.Getenv("RUNNER_TEMP")
		if p.Commit != sha || temp == "" {
			return fmt.Errorf("unexpected plan commit or missing RUNNER_TEMP")
		}
		images, err := r.publish(p, filepath.Join(temp, "tested"), os.Stdout)
		if err != nil {
			return err
		}
		return r.pinCompose("compose.yaml", filepath.Join(temp, "docker-compose.yml"), images)
	default:
		return fmt.Errorf("unknown command %q", args[0])
	}
}
func main() {
	if err := execute(os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
