package server

import (
	"encoding/json"
	"strings"
)

// The raw snapshot is authoritative. Its projection can be rebuilt without
// assigning replacement IDs or loading any previously indexed data.
type document struct {
	raw   json.RawMessage
	index documentIndex
}

type documentIndex struct {
	blocks []indexedBlock
	assets []string
	links  []pageLink
}

type pageLink struct {
	SourceBlock string `json:"source_block_id"`
	TargetPage  string `json:"target_page_id"`
	TargetBlock string `json:"target_block_id,omitempty"`
}

type indexedBlock struct {
	ID   string `json:"id"`
	Type string `json:"type"`
	Body string `json:"body"`
}

func inspectDocument(raw json.RawMessage, assignIDs bool) (document, error) {
	var index documentIndex
	var body strings.Builder
	seen := make(map[string]bool)
	seenLinks := make(map[pageLink]bool)
	snapshot, err := scanDocument(raw, assignIDs, func(n validatedNode) {
		if n.assetID != "" {
			id := strings.ToLower(n.assetID)
			if !seen[id] {
				seen[id] = true
				index.assets = append(index.assets, id)
			}
		}
		if n.blockID != "" {
			body.Reset()
			index.blocks = append(index.blocks, indexedBlock{ID: n.blockID, Type: n.kind, Body: n.text})
			return
		}
		// Only text blocks can have inline children, so their parent is the
		// most recent block. Tables and lists never duplicate their text.
		appendInlineText(&body, n.kind, n.text)
		parent := &index.blocks[len(index.blocks)-1]
		parent.Body = body.String()
		if n.targetPage != "" {
			link := pageLink{parent.ID, n.targetPage, n.targetBlock}
			if !seenLinks[link] {
				seenLinks[link] = true
				index.links = append(index.links, link)
			}
		}
	})
	if err != nil {
		return document{}, err
	}
	return document{raw: snapshot, index: index}, nil
}

func appendInlineText(body *strings.Builder, kind, text string) {
	switch kind {
	case "text":
		body.WriteString(text)
	case "hardBreak":
		body.WriteByte('\n')
	}
}
