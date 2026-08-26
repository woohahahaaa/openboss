package config

import (
	"reflect"
	"testing"
)

func TestDefaultsOwnerTimingSeconds(t *testing.T) {
	// When
	cfg := Defaults()

	// Then
	if cfg.OwnerDisconnectDebounceSec != 10 {
		t.Errorf("OwnerDisconnectDebounceSec = %d, want 10", cfg.OwnerDisconnectDebounceSec)
	}
	if cfg.OwnerObservationStaleSec != 300 {
		t.Errorf("OwnerObservationStaleSec = %d, want 300", cfg.OwnerObservationStaleSec)
	}
}

func TestLoadFromFillsMissingOwnerTimingSeconds(t *testing.T) {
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
	if cfg.OwnerDisconnectDebounceSec != 10 {
		t.Errorf("OwnerDisconnectDebounceSec = %d, want 10", cfg.OwnerDisconnectDebounceSec)
	}
	if cfg.OwnerObservationStaleSec != 300 {
		t.Errorf("OwnerObservationStaleSec = %d, want 300", cfg.OwnerObservationStaleSec)
	}
	if cfg.QuietDefaultMin != 1 {
		t.Errorf("QuietDefaultMin = %d, want 1 preserved", cfg.QuietDefaultMin)
	}
}

func TestOwnerTimingFieldsKeysMatchJSONTags(t *testing.T) {
	// Given
	wantFields := map[string]string{
		"ownerDisconnectDebounceSec": "OwnerDisconnectDebounceSec",
		"ownerObservationStaleSec":   "OwnerObservationStaleSec",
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

func TestOwnerTimingSecondsSaveLoadRoundTrip(t *testing.T) {
	// Given
	path := t.TempDir() + "/config.json"
	cfg := Defaults()
	cfg.OwnerDisconnectDebounceSec = 17
	cfg.OwnerObservationStaleSec = 601
	if err := SaveTo(path, cfg); err != nil {
		t.Fatalf("SaveTo: %v", err)
	}

	// When
	loaded, err := LoadFrom(path)

	// Then
	if err != nil {
		t.Fatalf("LoadFrom: %v", err)
	}
	if loaded.OwnerDisconnectDebounceSec != 17 {
		t.Errorf("OwnerDisconnectDebounceSec = %d, want 17", loaded.OwnerDisconnectDebounceSec)
	}
	if loaded.OwnerObservationStaleSec != 601 {
		t.Errorf("OwnerObservationStaleSec = %d, want 601", loaded.OwnerObservationStaleSec)
	}
}
