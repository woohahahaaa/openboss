package config

import (
	"reflect"
	"testing"
)

func TestDefaultsEyeTimingSeconds(t *testing.T) {
	// When
	cfg, err := Defaults()
	if err != nil {
		t.Fatal(err)
	}

	// Then
	if cfg.SessionEyePairTimeoutSec != 60 {
		t.Errorf("SessionEyePairTimeoutSec = %d, want 60", cfg.SessionEyePairTimeoutSec)
	}
	if cfg.EyeDisplayRetentionSec != 60 {
		t.Errorf("EyeDisplayRetentionSec = %d, want 60", cfg.EyeDisplayRetentionSec)
	}
}

func TestLoadFromFillsMissingEyeTimingSeconds(t *testing.T) {
	// Given
	path := t.TempDir() + "/config.json"
	if err := writeTestConfig(path, `{"quietDefaultMin":1}`); err != nil {
		t.Fatal(err)
	}

	// When
	cfg, err := LoadFrom(path)

	// Then
	if err != nil {
		t.Fatalf("LoadFrom: %v", err)
	}
	if cfg.SessionEyePairTimeoutSec != 60 {
		t.Errorf("SessionEyePairTimeoutSec = %d, want 60", cfg.SessionEyePairTimeoutSec)
	}
	if cfg.EyeDisplayRetentionSec != 60 {
		t.Errorf("EyeDisplayRetentionSec = %d, want 60", cfg.EyeDisplayRetentionSec)
	}
	if cfg.QuietDefaultMin != 1 {
		t.Errorf("QuietDefaultMin = %d, want 1 preserved", cfg.QuietDefaultMin)
	}
}

func TestEyeTimingFieldsKeysMatchJSONTags(t *testing.T) {
	// Given
	wantFields := map[string]string{
		"sessionEyePairTimeoutSec": "SessionEyePairTimeoutSec",
		"eyeDisplayRetentionSec":   "EyeDisplayRetentionSec",
	}
	fieldsByKey := make(map[string]Field, len(Fields()))
	for _, field := range Fields() {
		fieldsByKey[field.Key] = field
	}
	configType := reflect.TypeOf(Config{})

	for key, exported := range wantFields {
		t.Run(key, func(t *testing.T) {
			// When
			metadata, metadataExists := fieldsByKey[key]
			configField, configFieldExists := configType.FieldByName(exported)

			// Then
			if !metadataExists {
				t.Errorf("Fields() has no entry for %q", key)
			}
			if !configFieldExists {
				t.Fatalf("Config has no field %q", exported)
			}
			if tag := configField.Tag.Get("json"); tag != key {
				t.Errorf("Config.%s JSON tag = %q, want %q", exported, tag, key)
			}
			if metadata.Key != key {
				t.Errorf("Field.Key = %q, want %q", metadata.Key, key)
			}
		})
	}
}

func TestEyeTimingSecondsSaveLoadRoundTrip(t *testing.T) {
	// Given
	path := t.TempDir() + "/config.json"
	cfg, err := Defaults()
	if err != nil {
		t.Fatal(err)
	}
	cfg.SessionEyePairTimeoutSec = 17
	cfg.EyeDisplayRetentionSec = 601
	if err := SaveTo(path, cfg); err != nil {
		t.Fatalf("SaveTo: %v", err)
	}

	// When
	loaded, err := LoadFrom(path)

	// Then
	if err != nil {
		t.Fatalf("LoadFrom: %v", err)
	}
	if loaded.SessionEyePairTimeoutSec != 17 {
		t.Errorf("SessionEyePairTimeoutSec = %d, want 17", loaded.SessionEyePairTimeoutSec)
	}
	if loaded.EyeDisplayRetentionSec != 601 {
		t.Errorf("EyeDisplayRetentionSec = %d, want 601", loaded.EyeDisplayRetentionSec)
	}
}
