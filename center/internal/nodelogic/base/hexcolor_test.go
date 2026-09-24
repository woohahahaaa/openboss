package base

import (
	"testing"

	"github.com/woohahahaaa/wogo/center/internal/sheet"
)

func TestIsHexColor(t *testing.T) {
	ok := []string{"#fff", "#4cc157", "#4CC157FF", "#abcd"}
	bad := []string{"", "green", "red", "#xyz", "#12345", "4cc157", "#1234567", "rgb(1,2,3)"}
	for _, v := range ok {
		if !isHexColor(v) {
			t.Errorf("isHexColor(%q) = false, want true", v)
		}
	}
	for _, v := range bad {
		if isHexColor(v) {
			t.Errorf("isHexColor(%q) = true, want false", v)
		}
	}
}

func TestStateColorSetterRejectsNames(t *testing.T) {
	n := &sheet.Node{}
	set := fieldSetters["StateColor"]
	if set == nil {
		t.Fatal("StateColor setter missing")
	}
	if !set(n, "#4cc157") || n.StateColor != "#4cc157" {
		t.Fatalf("hex value rejected: %q", n.StateColor)
	}
	if set(n, "green") || n.StateColor != "#4cc157" {
		t.Fatalf("colour name accepted: %q", n.StateColor)
	}
}
