package server

import (
	"context"
	"encoding/json"
	"strconv"
	"strings"
	"time"

	"github.com/redis/go-redis/v9"
)

type outlineItem struct {
	ID    string `json:"id"`
	Level int    `json:"level"`
	Text  string `json:"text"`
}

func pageOutline(doc json.RawMessage) ([]outlineItem, error) {
	// Ignore nested headings and avoid materializing every attribute and
	// mark in long documents when only a top-level outline is requested.
	var root struct {
		Content []struct {
			Type  string
			Attrs struct {
				ID    string
				Level any
			}
			Content []struct {
				Type string
				Text string
			}
		}
	}
	if err := json.Unmarshal(doc, &root); err != nil {
		return nil, err
	}
	items := []outlineItem{}
	for _, n := range root.Content {
		if n.Type != "heading" {
			continue
		}
		var text strings.Builder
		for _, in := range n.Content {
			appendInlineText(&text, in.Type, in.Text)
		}
		level, _ := n.Attrs.Level.(float64)
		items = append(items, outlineItem{ID: n.Attrs.ID, Level: int(level), Text: text.String()})
	}
	return items, nil
}

func (a *App) loadOutline(ctx context.Context, page *pageSnapshot, created time.Time) error {
	cacheKey := "outline:v1:" + page.ID + ":" + strconv.Itoa(page.Version)
	// After a restore a page may have the same ID and head version but a
	// different body. Never reuse derived state from the earlier installation.
	tag := page.InstanceID + "/" + created.UTC().Format(time.RFC3339Nano)
	type cachedOutline struct {
		Tag     string
		Outline []outlineItem
	}
	cacheable := false
	if a.redis != nil {
		read, cancel := context.WithTimeout(ctx, 150*time.Millisecond)
		data, err := a.redis.Get(read, cacheKey).Bytes()
		cancel()
		// On a network error avoid a second timeout on the write path.
		cacheable = err == nil || err == redis.Nil
		if err == nil {
			var cached cachedOutline
			if json.Unmarshal(data, &cached) == nil && cached.Tag == tag && cached.Outline != nil {
				page.Outline = cached.Outline
				return nil
			}
		}
	}
	items, err := pageOutline(page.Doc)
	if err != nil {
		return err
	}
	page.Outline = items
	if cacheable {
		data, err := json.Marshal(cachedOutline{Tag: tag, Outline: items})
		if err == nil {
			write, cancel := context.WithTimeout(ctx, 150*time.Millisecond)
			defer cancel()
			_ = a.redis.Set(write, cacheKey, data, 10*time.Minute).Err()
		}
	}
	return nil
}
