package server

import (
	"fmt"
	"os"
	"strings"
	"testing"
)

// Set THINKFLOW_MARKDOWN_BENCHMARK to measure an exported manual instead
// of the built-in 50,000-character document. Reading the file is untimed.
func BenchmarkMarkdownImport(b *testing.B) {
	var input []byte
	if path := os.Getenv("THINKFLOW_MARKDOWN_BENCHMARK"); path != "" {
		var err error
		input, err = os.ReadFile(path)
		if err != nil {
			b.Fatal(err)
		}
	} else {
		var sample strings.Builder
		paragraph := strings.Repeat("核对部件名称与编号。", 10)
		for i := range 500 {
			fmt.Fprintf(&sample, "<a id=\"b-00000000-0000-4000-8000-%012d\"></a>\n\n%s\n\n", i, paragraph)
		}
		input = []byte(sample.String())
	}
	for _, bench := range []struct {
		name string
		run  func() error
	}{
		{"Check", func() error { return checkMarkdownInput(input) }},
		{"Decode", func() error { _, _, err := decodeMarkdown(b.Context(), input); return err }},
		{"Parse", func() error { _, _, err := parseMarkdown(b.Context(), input); return err }},
	} {
		b.Run(bench.name, func(b *testing.B) {
			b.SetBytes(int64(len(input)))
			b.ReportAllocs()
			for b.Loop() {
				if err := bench.run(); err != nil {
					b.Fatal(err)
				}
			}
		})
	}
}
