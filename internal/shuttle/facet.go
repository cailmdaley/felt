package shuttle

import (
	"fmt"
	"strings"
	"time"

	"github.com/cailmdaley/felt/internal/felt"
	"gopkg.in/yaml.v3"
)

// FacetKey names the optional Shuttle configuration in fiber frontmatter.
const FacetKey = "shuttle"

// RuntimeKey names machine-managed continuation state inside the Shuttle facet.
const RuntimeKey = "runtime"

// RuntimeTimestamp reads a runtime instant from decoded YAML or JSON. YAML
// timestamps decode as time.Time when bare and as strings when quoted.
// Missing or invalid timestamps return the zero time.
func RuntimeTimestamp(value any) time.Time {
	switch value := value.(type) {
	case time.Time:
		return value
	case string:
		stamp, _ := time.Parse(time.RFC3339Nano, value)
		return stamp
	default:
		return time.Time{}
	}
}

// RuntimeTime reads one instant from shuttle.runtime, zero when it is absent.
func RuntimeTime(f *felt.Felt, key string) time.Time {
	stamp := felt.MappingValueNode(felt.MappingValueNode(f.ExtraFields[FacetKey], RuntimeKey), key)
	if stamp == nil {
		return time.Time{}
	}
	return RuntimeTimestamp(stamp.Value)
}

// RuntimeString reads a text field of shuttle.runtime, or "".
func RuntimeString(f *felt.Felt, key string) string {
	value := felt.MappingValueNode(felt.MappingValueNode(f.ExtraFields[FacetKey], RuntimeKey), key)
	if value == nil {
		return ""
	}
	return value.Value
}

func facetNode(f *felt.Felt) (*yaml.Node, bool) {
	node, ok := f.ExtraFields[FacetKey]
	if !ok || node == nil || node.Kind != yaml.MappingNode {
		return nil, false
	}
	return node, true
}

// HasFacet reports whether the fiber carries a mapping-valued Shuttle facet.
func HasFacet(f *felt.Felt) bool {
	_, ok := facetNode(f)
	return ok
}

// BlockOf decodes the fiber's Shuttle facet. It returns false when the fiber
// has no mapping-valued facet.
func BlockOf(f *felt.Felt) (*Block, bool, error) {
	node, ok := facetNode(f)
	if !ok {
		return nil, false, nil
	}
	for _, field := range []struct{ key, tag, kind string }{
		{"role", "!!str", "string"},
		{"seat", "!!bool", "boolean"},
		{"swarm", "!!bool", "boolean"},
	} {
		if value := felt.MappingValueNode(node, field.key); value != nil && (value.Kind != yaml.ScalarNode || value.Tag != field.tag) {
			return nil, true, fmt.Errorf("shuttle.%s must be a %s", field.key, field.kind)
		}
	}
	var block Block
	if err := node.Decode(&block); err != nil {
		return nil, true, fmt.Errorf("shuttle: block is malformed: %w", err)
	}
	// The role is the fiber's top-level `role:`. A `shuttle.role` inside the
	// block answers only when that is absent: fibers written before the role
	// moved out of the block, and by hosts not yet upgraded.
	if f.Role != "" {
		block.Role = f.Role
	}
	block.Ran = ranAgent(node)
	return &block, true, nil
}

// ranAgent is a facet's `runtime.agent`, or "".
func ranAgent(facet *yaml.Node) string {
	runtime := felt.MappingValueNode(facet, RuntimeKey)
	if runtime == nil || runtime.Kind != yaml.MappingNode {
		return ""
	}
	if ran := felt.MappingValueNode(runtime, "agent"); ran != nil && ran.Kind == yaml.ScalarNode {
		return ran.Value
	}
	return ""
}

// SetField replaces one string-valued key inside the existing Shuttle facet.
func SetField(f *felt.Felt, key, value string) error {
	node, ok := facetNode(f)
	if !ok {
		return fmt.Errorf("shuttle: no shuttle block present to set %q on", key)
	}
	felt.SetMappingScalar(node, key, value)
	return nil
}

// SetNodeField replaces or removes one typed key inside the existing facet.
func SetNodeField(f *felt.Felt, key string, value any) error {
	node, ok := facetNode(f)
	if !ok {
		return fmt.Errorf("shuttle: no shuttle block present to set %q on", key)
	}
	return felt.SetMappingNode(node, key, value)
}

func runtimeNode(f *felt.Felt) *yaml.Node {
	facet, ok := facetNode(f)
	if !ok {
		return nil
	}
	if existing := felt.MappingValueNode(facet, RuntimeKey); existing != nil {
		if existing.Kind == yaml.MappingNode {
			return existing
		}
		existing.Kind = yaml.MappingNode
		existing.Tag = "!!map"
		existing.Value = ""
		existing.Style = 0
		existing.Content = nil
		return existing
	}
	runtime := &yaml.Node{Kind: yaml.MappingNode, Tag: "!!map"}
	facet.Content = append(facet.Content,
		&yaml.Node{Kind: yaml.ScalarNode, Tag: "!!str", Value: RuntimeKey},
		runtime,
	)
	return runtime
}

// SetRuntimeField writes one machine-managed key inside shuttle.runtime. An
// empty value removes that key; the runtime mapping is created as needed.
func SetRuntimeField(f *felt.Felt, key, value string) error {
	runtime := runtimeNode(f)
	if runtime == nil {
		return fmt.Errorf("shuttle: no shuttle block present to set runtime.%q on", key)
	}
	if value == "" {
		felt.RemoveMappingKey(runtime, key)
		return nil
	}
	felt.SetMappingScalar(runtime, key, value)
	return nil
}

// ClearRuntimeField removes one key from shuttle.runtime only if the runtime
// mapping already exists, avoiding creating an empty `runtime: {}` block.
func ClearRuntimeField(f *felt.Felt, key string) {
	facet, ok := facetNode(f)
	if !ok {
		return
	}
	existing := felt.MappingValueNode(facet, RuntimeKey)
	if existing == nil || existing.Kind != yaml.MappingNode {
		return
	}
	felt.RemoveMappingKey(existing, key)
}

var configKeys = map[string]bool{
	"kind": true, "host": true, "project_dir": true, "agent": true,
	"effort": true, "chrome": true, "ultracode": true, "swarm": true, "schedule": true, "pulse": true,
	"role": true, "channel": true, "seat": true, "thread_parent": true, "change": true,
}

// stateKeys are the Block fields SetConfig never writes from the typed block:
// the facet's own node stands. Surface is a legacy opaque value; a question, a
// review mark and what a rest waits for are lifecycle state; the role lives in
// the fiber's top-level `role:`.
var stateKeys = []string{"surface", "ask", "review", "blocked_on", "role"}

// SetConfig replaces the typed configuration while preserving runtime and
// unknown sibling fields in the facet. The block's role is written to the
// fiber's top-level `role:`, and the facet keeps none.
func SetConfig(f *felt.Felt, block *Block) error {
	if block.Role != "" {
		f.Role = block.Role
	}
	node, ok := facetNode(f)
	if !ok {
		withoutRole := *block
		withoutRole.Role = ""
		return f.SetExtraField(FacetKey, &withoutRole)
	}
	var encoded yaml.Node
	if err := encoded.Encode(block); err != nil {
		return err
	}
	if encoded.Kind != yaml.MappingNode {
		return fmt.Errorf("shuttle: encoded config block is not a mapping")
	}
	for _, key := range stateKeys {
		felt.RemoveMappingKey(&encoded, key)
	}
	for i := 0; i+1 < len(node.Content); i += 2 {
		key := strings.TrimSpace(node.Content[i].Value)
		if configKeys[key] && !(key == "thread_parent" && block.ThreadParent == nil) {
			continue
		}
		encoded.Content = append(encoded.Content, node.Content[i], node.Content[i+1])
	}
	if f.ExtraFields == nil {
		f.ExtraFields = map[string]*yaml.Node{}
	}
	f.ExtraFields[FacetKey] = &encoded
	return nil
}

// ValidateFacet checks a mapping-valued Shuttle facet against its block schema.
func ValidateFacet(f *felt.Felt) error {
	block, ok, err := BlockOf(f)
	if err != nil {
		return err
	}
	if !ok {
		return nil
	}
	if errs := Validate(block, nil); len(errs) > 0 {
		return fmt.Errorf("invalid shuttle: block:\n%s", errs.Error())
	}
	return nil
}

// Resolve attaches the flat facet and its resolved agent/schedule view to the
// fiber's JSON representation. Facet data remains in frontmatter unchanged.
func Resolve(f *felt.Felt, reg *AgentRegistry, now time.Time) error {
	node, ok := facetNode(f)
	if !ok {
		return nil
	}
	var flat map[string]interface{}
	if err := node.Decode(&flat); err != nil || flat == nil {
		return nil
	}
	// Office fields have a stable type in the daemon-facing projection: `role`
	// is the office, the charter's slug, and `person` who is responsible.
	role, _ := flat["role"].(string)
	if f.Role != "" {
		role = f.Role
	}
	seat, _ := flat["seat"].(bool)
	flat["role"] = ""
	flat["person"] = ""
	if role != "" {
		flat["role"] = OfficeOf(role)
		flat["person"] = PersonOf(role)
	}
	flat["seat"] = seat
	// Resolve the same normalized office fields the read projection exposes.
	// Decode a copy so reads never rewrite the synchronized document.
	var projected yaml.Node
	if err := projected.Encode(flat); err != nil {
		return err
	}
	var block Block
	if err := projected.Decode(&block); err == nil {
		block.Ran = ranAgent(node)
		if resolved, err := ResolveBlock(&block, reg, now); err == nil && !resolved.IsEmpty() {
			if _, exists := flat["resolved"]; !exists {
				flat["resolved"] = resolved
			}
		}
	}
	f.SetJSONField(FacetKey, flat)
	return nil
}

// SetRole makes role the fiber's role, removing any `shuttle.role` from its
// facet; an empty role clears it.
func SetRole(f *felt.Felt, role string) error {
	if err := f.SetRole(role); err != nil {
		return err
	}
	return SetNodeField(f, "role", nil)
}
