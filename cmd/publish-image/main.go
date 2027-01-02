// Command publish-image publishes the checked-out commit under the workflow's
// repository-wide release lock. Build and tag operations stream their logs.
package main

import (
	"fmt"
	"os"
	"os/exec"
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

func main() {
	if _, err := publish(commands{}, os.Getenv("DOCKERHUB_IMAGE"), os.Getenv("GITHUB_SHA"), os.Stdout); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
