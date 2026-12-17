package exam

import (
	"bufio"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

func repoComposePath() string {
	return filepath.Clean(filepath.Join("..", "..", "docker-compose.yml"))
}

// altmountImageFromCompose reads the pinned AltMount image directly from docker-compose.yml so the exam never drifts.
func altmountImageFromCompose(path string) (string, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", fmt.Errorf("open %s: %w", path, err)
	}
	defer f.Close()

	inServices := false
	inAltmount := false
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		raw := sc.Text()
		trimmed := strings.TrimSpace(raw)
		if trimmed == "" || strings.HasPrefix(trimmed, "#") {
			continue
		}
		indent := len(raw) - len(strings.TrimLeft(raw, " "))
		if indent == 0 {
			inServices = trimmed == "services:"
			inAltmount = false
			continue
		}
		if !inServices {
			continue
		}
		if indent == 2 {
			inAltmount = trimmed == "altmount:"
			continue
		}
		if inAltmount && strings.HasPrefix(trimmed, "image:") {
			val := strings.TrimSpace(strings.TrimPrefix(trimmed, "image:"))
			if idx := strings.Index(val, " #"); idx >= 0 {
				val = strings.TrimSpace(val[:idx])
			}
			val = strings.Trim(val, `"'`)
			if val == "" {
				return "", fmt.Errorf("empty altmount image in %s", path)
			}
			if !strings.Contains(val, "@sha256:") {
				return "", fmt.Errorf("altmount image %q in %s is not pinned by digest", val, path)
			}
			return val, nil
		}
	}
	if err := sc.Err(); err != nil {
		return "", fmt.Errorf("read %s: %w", path, err)
	}
	return "", fmt.Errorf("altmount service image not found in %s", path)
}
