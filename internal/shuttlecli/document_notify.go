package shuttlecli

import (
	"encoding/json"
	"time"

	"github.com/cailmdaley/felt/internal/felt"
)

// writeFiber announces successful local writes without making the daemon a dependency.
func (a *app) writeFiber(st *felt.Storage, f *felt.Felt) error {
	if err := st.Write(f); err != nil {
		return err
	}
	endpoint, err := a.daemonEndpoint("/api/v1/document-changed")
	if err != nil {
		return nil
	}
	body, err := json.Marshal(map[string]string{"fiber_id": f.UID})
	if err != nil {
		return nil
	}
	_, _ = a.postDaemon(endpoint, body, 500*time.Millisecond)
	return nil
}
