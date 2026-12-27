package shuttlecli

import (
	"bufio"
	"encoding/json"
	"fmt"
	"io"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"
)

type findPostFile struct {
	Path    string `json:"path"`
	Name    string `json:"name"`
	Caption string `json:"caption,omitempty"`
}

type findPostHit struct {
	ID      string         `json:"id"`
	Kind    string         `json:"kind"`
	Time    string         `json:"time"`
	Sender  string         `json:"sender"`
	To      string         `json:"to,omitempty"`
	Person  string         `json:"person,omitempty"`
	Channel string         `json:"channel"`
	Fiber   string         `json:"fiber,omitempty"`
	UID     string         `json:"uid,omitempty"`
	Origin  string         `json:"origin,omitempty"`
	Text    string         `json:"text"`
	Files   []findPostFile `json:"files"`
}

type boardPostQuery struct {
	Query   string
	Person  string
	Channel string
	Since   string
	Fiber   string
	Limit   int
}

type boardPostSearchResult struct {
	Posts      []findPostHit `json:"posts"`
	PostsTotal int           `json:"posts_total"`
}

func (a *app) searchBoardPosts(pq boardPostQuery) (boardPostSearchResult, error) {
	if pq.Limit <= 0 {
		pq.Limit = 15
	}
	if res, ok := a.searchBoardPostsViaDaemon(pq); ok {
		return res, nil
	}
	return a.searchBoardPostsLocal(pq)
}

func (a *app) searchBoardPostsViaDaemon(pq boardPostQuery) (boardPostSearchResult, bool) {
	endpoint, err := a.daemonEndpoint("/api/v1/board/posts")
	if err != nil {
		return boardPostSearchResult{}, false
	}
	q := url.Values{}
	if strings.TrimSpace(pq.Query) != "" {
		q.Set("q", strings.TrimSpace(pq.Query))
	}
	if strings.TrimSpace(pq.Person) != "" {
		q.Set("person", strings.TrimSpace(pq.Person))
	}
	if strings.TrimSpace(pq.Channel) != "" {
		q.Set("channel", strings.TrimSpace(pq.Channel))
	}
	if strings.TrimSpace(pq.Since) != "" {
		q.Set("since", strings.TrimSpace(pq.Since))
	}
	if strings.TrimSpace(pq.Fiber) != "" {
		q.Set("fiber", strings.TrimSpace(pq.Fiber))
	}
	if pq.Limit > 0 {
		q.Set("limit", strconv.Itoa(pq.Limit))
	}
	body, err := a.getDaemon(endpoint+"?"+q.Encode(), daemonReadTimeout)
	if err != nil {
		return boardPostSearchResult{}, false
	}
	var res boardPostSearchResult
	if err := json.Unmarshal(body, &res); err != nil {
		return boardPostSearchResult{}, false
	}
	if res.Posts == nil {
		res.Posts = []findPostHit{}
	}
	return res, true
}

func (a *app) searchBoardPostsLocal(pq boardPostQuery) (boardPostSearchResult, error) {
	var sinceMs int64
	if strings.TrimSpace(pq.Since) != "" {
		parsed, err := parseTranscriptSince(pq.Since, a.eventNow())
		if err != nil {
			return boardPostSearchResult{}, err
		}
		t, err := time.Parse(time.RFC3339, parsed)
		if err != nil {
			return boardPostSearchResult{}, err
		}
		sinceMs = t.UnixMilli()
	}

	sink, enabled := a.eventsSink()
	if !enabled {
		return boardPostSearchResult{Posts: []findPostHit{}}, nil
	}

	records := map[string]boardRecord{}
	captions := map[string]string{}
	for _, path := range []string{sink + ".1", sink} {
		readLocalBoardEvents(path, records, captions)
	}

	clauses := parsePostQuery(pq.Query)
	personFilter := strings.ToLower(strings.TrimSpace(pq.Person))
	channelFilter := strings.ToLower(strings.TrimPrefix(strings.TrimSpace(pq.Channel), "#"))
	fiberFilter := strings.ToLower(strings.TrimSpace(pq.Fiber))

	type scored struct {
		at  int64
		hit findPostHit
	}
	var matched []scored
	for _, rec := range records {
		if !isPostKind(rec.Kind) {
			continue
		}
		if strings.TrimSpace(rec.Text) == "" && len(rec.Files) == 0 {
			continue
		}
		at := rec.ReceivedAt
		if at == 0 {
			at = rec.Timestamp
		}
		if sinceMs > 0 && at < sinceMs {
			continue
		}
		hit := buildLocalPostHit(rec, captions)
		if !postMatchesPerson(hit, rec, personFilter) ||
			!postMatchesChannel(hit, rec, channelFilter) ||
			!postMatchesFiber(hit, fiberFilter) ||
			!postMatchesQuery(hit, rec, clauses) {
			continue
		}
		matched = append(matched, scored{at: at, hit: hit})
	}
	sort.Slice(matched, func(i, j int) bool {
		if matched[i].at != matched[j].at {
			return matched[i].at > matched[j].at
		}
		return matched[i].hit.ID > matched[j].hit.ID
	})
	total := len(matched)
	limit := pq.Limit
	if limit <= 0 {
		limit = 15
	}
	if len(matched) > limit {
		matched = matched[:limit]
	}
	posts := make([]findPostHit, len(matched))
	for i, m := range matched {
		posts[i] = m.hit
	}
	return boardPostSearchResult{Posts: posts, PostsTotal: total}, nil
}

func readLocalBoardEvents(path string, records map[string]boardRecord, captions map[string]string) {
	f, err := os.Open(path)
	if err != nil {
		return
	}
	defer f.Close()
	scanner := bufio.NewScanner(f)
	scanner.Buffer(make([]byte, 64*1024), 4*1024*1024)
	for scanner.Scan() {
		line := scanner.Bytes()
		var header struct {
			Type string `json:"type"`
		}
		if json.Unmarshal(line, &header) != nil {
			continue
		}
		switch header.Type {
		case "board":
			var rec boardRecord
			if json.Unmarshal(line, &rec) == nil && rec.ID != "" && rec.Timestamp > 0 {
				records[rec.ID] = rec
			}
		case "file_sent":
			var ev struct {
				Files   []string `json:"files"`
				Caption string   `json:"caption"`
			}
			if json.Unmarshal(line, &ev) == nil && strings.TrimSpace(ev.Caption) != "" {
				for _, p := range ev.Files {
					captions[p] = strings.TrimSpace(ev.Caption)
				}
			}
		default:
			var ev struct {
				ToolInput struct {
					Files   []string `json:"files"`
					Caption string   `json:"caption"`
				} `json:"toolInput"`
			}
			if json.Unmarshal(line, &ev) == nil && strings.TrimSpace(ev.ToolInput.Caption) != "" {
				for _, p := range ev.ToolInput.Files {
					captions[p] = strings.TrimSpace(ev.ToolInput.Caption)
				}
			}
		}
	}
}

func isPostKind(kind string) bool {
	switch kind {
	case "post", "asked", "closed", "human":
		return true
	default:
		return false
	}
}

func displayPersonName(p string) string {
	p = strings.TrimSpace(p)
	if p == "" {
		return ""
	}
	return strings.ToUpper(p[:1]) + p[1:]
}

func buildLocalPostHit(rec boardRecord, captions map[string]string) findPostHit {
	at := rec.ReceivedAt
	if at == 0 {
		at = rec.Timestamp
	}
	sender := "someone"
	fiberID := rec.Fiber
	var person, channel, to string
	if rec.By != nil {
		if rec.By.ID != "" {
			fiberID = rec.By.ID
		}
		switch {
		case rec.By.Label != "":
			sender = rec.By.Label
		case rec.By.ID != "":
			sender = rec.By.ID
		case rec.By.Fiber != "":
			sender = rec.By.Fiber
		case rec.By.Session != "":
			sender = rec.By.Session
		}
		if rec.By.Person != "" {
			person = strings.ToLower(rec.By.Person)
			channel = displayPersonName(rec.By.Person)
		}
	}
	if rec.To != nil {
		switch {
		case rec.To.Person != "":
			to = displayPersonName(rec.To.Person)
			if person == "" {
				person = strings.ToLower(rec.To.Person)
			}
		case rec.To.Label != "":
			to = rec.To.Label
		case rec.To.Fiber != "":
			to = rec.To.Fiber
		}
	}
	if channel == "" {
		channel = "#misc"
	}
	files := make([]findPostFile, 0, len(rec.Files))
	for _, p := range rec.Files {
		if p == "" {
			continue
		}
		files = append(files, findPostFile{
			Path:    p,
			Name:    filepath.Base(p),
			Caption: captions[p],
		})
	}
	return findPostHit{
		ID:      rec.ID,
		Kind:    rec.Kind,
		Time:    time.UnixMilli(at).UTC().Format(time.RFC3339Nano),
		Sender:  sender,
		To:      to,
		Person:  person,
		Channel: channel,
		Fiber:   fiberID,
		UID:     rec.Fiber,
		Origin:  rec.OriginName,
		Text:    rec.Text,
		Files:   files,
	}
}

func postMatchesPerson(hit findPostHit, rec boardRecord, filter string) bool {
	if filter == "" {
		return true
	}
	candidates := []string{hit.Person, hit.Sender, hit.To}
	if rec.By != nil {
		candidates = append(candidates, rec.By.Person, rec.By.Label)
	}
	if rec.To != nil {
		candidates = append(candidates, rec.To.Person, rec.To.Label)
	}
	for _, c := range candidates {
		if c != "" && strings.Contains(strings.ToLower(c), filter) {
			return true
		}
	}
	return false
}

func postMatchesChannel(hit findPostHit, rec boardRecord, filter string) bool {
	if filter == "" {
		return true
	}
	ch := strings.ToLower(strings.TrimPrefix(hit.Channel, "#"))
	if ch == filter {
		return true
	}
	if rec.To != nil && strings.ToLower(rec.To.Person) == filter {
		return true
	}
	return false
}

func postMatchesFiber(hit findPostHit, filter string) bool {
	if filter == "" {
		return true
	}
	uid := strings.ToLower(hit.UID)
	fiber := strings.ToLower(hit.Fiber)
	return uid == filter || fiber == filter || (fiber != "" && strings.HasPrefix(fiber, filter+"/"))
}

func postMatchesQuery(hit findPostHit, rec boardRecord, clauses [][]string) bool {
	if len(clauses) == 0 {
		return true
	}
	parts := []string{hit.Text, hit.Sender, hit.To, hit.Person, hit.Channel, hit.Fiber}
	if rec.By != nil {
		parts = append(parts, rec.By.Name, rec.By.ID)
	}
	for _, f := range hit.Files {
		parts = append(parts, f.Name, f.Caption)
	}
	hay := strings.ToLower(strings.Join(parts, "\n"))
	for _, alts := range clauses {
		ok := false
		for _, term := range alts {
			if strings.Contains(hay, term) {
				ok = true
				break
			}
		}
		if !ok {
			return false
		}
	}
	return true
}

func parsePostQuery(q string) [][]string {
	q = strings.TrimSpace(q)
	if q == "" {
		return nil
	}
	var tokens []string
	var cur strings.Builder
	inQuote := false
	flush := func() {
		if cur.Len() > 0 {
			tokens = append(tokens, cur.String())
			cur.Reset()
		}
	}
	for i := 0; i < len(q); i++ {
		ch := q[i]
		if ch == '"' {
			if inQuote {
				flush()
				inQuote = false
			} else {
				flush()
				inQuote = true
			}
			continue
		}
		if !inQuote && (ch == ' ' || ch == '\t' || ch == '\n') {
			flush()
			continue
		}
		cur.WriteByte(ch)
	}
	flush()

	var clauses [][]string
	joinOr := false
	for _, tok := range tokens {
		if tok == "OR" && len(clauses) > 0 {
			joinOr = true
			continue
		}
		term := strings.ToLower(tok)
		if joinOr {
			clauses[len(clauses)-1] = append(clauses[len(clauses)-1], term)
			joinOr = false
		} else {
			clauses = append(clauses, []string{term})
		}
	}
	return clauses
}

func writePostHits(out io.Writer, posts []findPostHit) {
	for _, p := range posts {
		when := p.Time
		if t, err := time.Parse(time.RFC3339Nano, p.Time); err == nil {
			when = t.Local().Format("2006-01-02 15:04")
		}
		header := fmt.Sprintf("%s  [%s]  %s", when, p.Channel, p.Sender)
		if p.To != "" {
			header += " → " + p.To
		}
		header += "  (" + p.ID + ")"
		fmt.Fprintln(out, header)
		if strings.TrimSpace(p.Text) != "" {
			fmt.Fprintln(out, "  "+boardSingleLine(p.Text))
		}
		for _, f := range p.Files {
			if f.Caption != "" {
				fmt.Fprintf(out, "  file: %s (%s)\n", f.Path, f.Caption)
			} else {
				fmt.Fprintf(out, "  file: %s\n", f.Path)
			}
		}
	}
}
