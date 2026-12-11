package transcriptindex

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"unicode"
)

type Options struct {
	Sessions         []string
	ExcludeSessions  []string
	Since            string
	Project, Harness string
	Limit            int
	PerMessage       bool
}
type Hit struct {
	Session   string  `json:"session"`
	Harness   string  `json:"harness"`
	Project   string  `json:"project"`
	Path      string  `json:"path"`
	Line      int64   `json:"line"`
	Timestamp string  `json:"timestamp"`
	Role      string  `json:"role"`
	Score     float64 `json:"score"`
	Snippet   string  `json:"snippet"`
	Matches   int     `json:"matches"`
}

// LiteralQuery quotes whitespace-separated terms, so operator names are
// ordinary words, and punctuation-separated path fragments stay adjacent.
// SQLite applies the index's tokenizer inside each quoted term. A message
// matches when it holds every term. An uppercase OR between two terms makes
// them alternatives, as web search does: "tuesday OR wednesday seminar" asks
// for seminar and either day. Without OR, a multi-term query also matches the
// terms as one phrase, an alternative a message can satisfy only by also
// holding every term, so it adds to BM25 and ranks the exact sequence first.
func LiteralQuery(query string) string {
	var groups [][]string
	joining := false
	for _, word := range strings.Fields(query) {
		if word == "OR" {
			joining = len(groups) > 0
			continue
		}
		if !strings.ContainsFunc(word, func(r rune) bool { return unicode.IsLetter(r) || unicode.IsNumber(r) || r == '_' }) {
			continue
		}
		word = strings.ReplaceAll(word, "\"", "\"\"")
		if joining {
			groups[len(groups)-1] = append(groups[len(groups)-1], word)
		} else {
			groups = append(groups, []string{word})
		}
		joining = false
	}
	var words, terms []string
	alternatives := false
	for _, group := range groups {
		quoted := make([]string, len(group))
		for k, word := range group {
			quoted[k] = "\"" + word + "\""
		}
		if len(group) == 1 {
			words = append(words, group[0])
			terms = append(terms, quoted[0])
			continue
		}
		alternatives = true
		terms = append(terms, "("+strings.Join(quoted, " OR ")+")")
	}
	if alternatives {
		return strings.Join(terms, " AND ")
	}
	if len(terms) < 2 {
		return strings.Join(terms, "")
	}
	return "\"" + strings.Join(words, " ") + "\" OR (" + strings.Join(terms, " AND ") + ")"
}

func (i *Index) Search(ctx context.Context, query string, opts Options) ([]Hit, error) {
	hits := []Hit{}
	match := LiteralQuery(query)
	if match == "" {
		return hits, nil
	}
	if opts.Sessions != nil && len(opts.Sessions) == 0 {
		return hits, nil
	}
	if opts.Limit == 0 {
		opts.Limit = 20
	}
	if opts.Limit < 0 {
		return nil, fmt.Errorf("limit must be positive")
	}
	// Native Codex exports can carry external-agent tools as assistant text.
	// Resolve their anchored envelopes at query time so populated indexes need
	// no rebuild; both the returned role and ranking use the effective role.
	const role = `CASE
 WHEN substr(m.text,1,28)='[external_agent_tool_result]' THEN 'tool_result'
 WHEN substr(m.text,1,26)='[external_agent_tool_call:' THEN 'tool_call'
 ELSE m.role END`
	// BM25 scores are negative; negate before applying the conversational-role
	// boost. A tool match can still win if its raw relevance is >1.5 times
	// that of a user/assistant match. Apply this before LIMIT, not to a shortlist.
	sql := `SELECT f.session,f.harness,f.project,f.path,m.line,m.timestamp,` + role + ` AS role,
 -bm25(search) * CASE WHEN (` + role + `) IN ('user','assistant') THEN 1.5 ELSE 1.0 END AS score,
 snippet(search,0,'«','»','…',40) AS snippet,m.id AS message_id
 FROM search JOIN messages m ON m.id=search.rowid JOIN files f ON f.id=m.file_id WHERE search MATCH ?`
	args := []any{match}
	if opts.Sessions != nil {
		sql += " AND " + SessionMatchSQL
		args = append(args, SessionMatchArg(opts.Sessions))
	}
	if len(opts.ExcludeSessions) > 0 {
		sql += " AND NOT " + SessionMatchSQL
		args = append(args, SessionMatchArg(opts.ExcludeSessions))
	}
	if opts.Since != "" {
		sql += " AND julianday(m.timestamp)>=julianday(?)"
		args = append(args, opts.Since)
	}
	if opts.Project != "" {
		sql += " AND substr(f.project,1,length(?))=?"
		args = append(args, opts.Project, opts.Project)
	}
	if opts.Harness != "" {
		sql += " AND f.harness=?"
		args = append(args, opts.Harness)
	}
	// Materialize FTS auxiliary values before applying window functions: SQLite
	// requires bm25 and snippet to run in the MATCH query's context.
	if opts.PerMessage {
		sql = "SELECT session,harness,project,path,line,timestamp,role,score,snippet,1 AS matches FROM (" + sql + ") ORDER BY score DESC,message_id LIMIT ?"
	} else {
		// A session ranks by its best message anywhere, but is represented by
		// its best main-thread message when it has one: that is the
		// conversation, where a subagent's match is often only its brief.
		sql = `WITH matched AS MATERIALIZED (` + sql + `), ranked AS (
 SELECT *, count(*) OVER (PARTITION BY session) AS matches,
 max(score) OVER (PARTITION BY session) AS session_score,
 row_number() OVER (PARTITION BY session ORDER BY instr(path,'/subagents/')=0 DESC,score DESC,message_id) AS position
 FROM matched)
 SELECT session,harness,project,path,line,timestamp,role,score,snippet,matches
 FROM ranked WHERE position=1 ORDER BY session_score DESC,message_id LIMIT ?`
	}
	args = append(args, opts.Limit)
	rows, err := i.db.QueryContext(ctx, sql, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var h Hit
		if err = rows.Scan(&h.Session, &h.Harness, &h.Project, &h.Path, &h.Line, &h.Timestamp, &h.Role, &h.Score, &h.Snippet, &h.Matches); err != nil {
			return nil, err
		}
		hits = append(hits, h)
	}
	return hits, rows.Err()
}

// SessionMatchSQL holds for a message m whose session id starts with one of the
// ids in its argument, a SessionMatchArg. Search prints sessions by their first
// eight characters, so a filter takes that form as well as a whole id.
const SessionMatchSQL = `m.file_id IN (SELECT files.id FROM files, json_each(?) AS want
 WHERE want.value!='' AND substr(files.session,1,length(want.value))=want.value)`

// SessionMatchArg encodes session ids as SessionMatchSQL's argument.
func SessionMatchArg(ids []string) string {
	data, _ := json.Marshal(ids)
	return string(data)
}
