package shuttlecli

import (
	"slices"
	"testing"
)

func TestChannelsDismissWritesBoardRecord(t *testing.T) {
	t.Parallel()
	env, sink, _ := sendFileTestEnv(t)
	if _, _, err := executeIn(t, env, "", "channels", "dismiss", "office:role:vizier:1", "--fiber", "UID"); err != nil {
		t.Fatal(err)
	}
	records := readBoardRecords(t, sink)
	if len(records) != 1 || records[0].Kind != "dismissed" || records[0].Text != "office:role:vizier:1" || records[0].Fiber != "UID" || records[0].ID == "" {
		t.Fatalf("records: %+v", records)
	}
}

func TestChannelsDismissWritesEachKeyInOrder(t *testing.T) {
	t.Parallel()
	env, sink, _ := sendFileTestEnv(t)
	if _, _, err := executeIn(t, env, "", "channels", "dismiss", "clear:U:5", "read:U:5", "read:channel:the mill:9"); err != nil {
		t.Fatal(err)
	}
	var keys []string
	last := ""
	for _, record := range readBoardRecords(t, sink) {
		// The daemon orders marks of one instant by their ids.
		if record.ID <= last {
			t.Fatalf("id %s does not follow %s", record.ID, last)
		}
		last = record.ID
		keys = append(keys, record.Kind+" "+record.Text)
	}
	if want := []string{"dismissed clear:U:5", "dismissed read:U:5", "dismissed read:channel:the mill:9"}; !slices.Equal(keys, want) {
		t.Fatalf("records: %q", keys)
	}
}

func TestChannelsPinWritesBoardRecord(t *testing.T) {
	t.Parallel()
	env, sink, _ := sendFileTestEnv(t)
	if _, _, err := executeIn(t, env, "", "channels", "pin", "role:vizier", "--fiber", "UID"); err != nil {
		t.Fatal(err)
	}
	records := readBoardRecords(t, sink)
	if len(records) != 1 || records[0].Kind != "pinned" || records[0].Text != "role:vizier" || records[0].Fiber != "UID" || records[0].ID == "" {
		t.Fatalf("records: %+v", records)
	}
}

func TestChannelsOrderWritesBoardRecord(t *testing.T) {
	t.Parallel()
	env, sink, _ := sendFileTestEnv(t)
	if _, _, err := executeIn(t, env, "", "channels", "order", "channel:the mill", "fiber:UID", "channel:spt"); err != nil {
		t.Fatal(err)
	}
	records := readBoardRecords(t, sink)
	want := []string{"channel:the mill", "fiber:UID", "channel:spt"}
	if len(records) != 1 || records[0].Kind != "ordered" || records[0].Text != "" || records[0].ID == "" || !slices.Equal(records[0].Keys, want) {
		t.Fatalf("records: %+v", records)
	}
}
