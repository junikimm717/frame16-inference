package main

import (
	"bytes"
	"encoding/json"
	"log"
	"os"
	"strings"
	"time"
)

// turnRecord is appended as one JSON line per completion to framechat/turns.jsonl.
// It captures request thinking settings, whether reasoning_content was emitted,
// and timing/speculation stats so skipped-thinking events are immediately visible.
type turnRecord struct {
	TS                 string   `json:"ts"`
	UnixTS             float64  `json:"unix_ts"`
	Transport          string   `json:"transport"`
	NMessages          int      `json:"n_messages"`
	HasSystem          bool     `json:"has_system"`
	PriorAssistant     int      `json:"prior_assistant"`
	PriorWithReasoning int      `json:"prior_with_reasoning"`
	EnableThinking     *bool    `json:"enable_thinking,omitempty"`
	ReasoningEffort    string   `json:"reasoning_effort,omitempty"`
	PreserveThinking   *bool    `json:"preserve_thinking,omitempty"`
	Temperature        *float64 `json:"temperature,omitempty"`
	PresencePenalty    *float64 `json:"presence_penalty,omitempty"`
	CachePrompt        *bool    `json:"cache_prompt,omitempty"`
	PromptPreview      string   `json:"prompt_preview,omitempty"`

	FirstField       string `json:"first_field"`
	ReasoningChunks  int    `json:"reasoning_chunks"`
	ReasoningChars   int    `json:"reasoning_chars"`
	ContentChunks    int    `json:"content_chunks"`
	ContentChars     int    `json:"content_chars"`
	InlineThinkTag   bool   `json:"inline_think_tag,omitempty"`
	FirstReasoning   string `json:"first_reasoning,omitempty"`
	FirstContent     string `json:"first_content,omitempty"`
	SkippedThinking  bool   `json:"skipped_thinking"`
	FinishReason     string `json:"finish_reason,omitempty"`
	Cancelled        bool   `json:"cancelled,omitempty"`
	Error            string `json:"error,omitempty"`

	TTFTMs       float64 `json:"ttft_ms,omitempty"`
	ThinkMs      float64 `json:"think_ms,omitempty"`
	DurationMs   float64 `json:"duration_ms"`
	PromptN      int     `json:"prompt_n,omitempty"`
	CacheN       int     `json:"cache_n,omitempty"`
	PredictedN   int     `json:"predicted_n,omitempty"`
	PromptTPS    float64 `json:"prompt_tps,omitempty"`
	PredictedTPS float64 `json:"predicted_tps,omitempty"`
	DraftN       int     `json:"draft_n,omitempty"`
	DraftAcc     int     `json:"draft_accepted,omitempty"`
}

type turnTracker struct {
	srv        *server
	start      time.Time
	firstTokAt time.Time
	thinkStart time.Time
	thinkEnd   time.Time
	rec        turnRecord
	firstR     strings.Builder
	firstC     strings.Builder
	finished   bool
}

func truncatePreview(s string, maxRunes int) string {
	s = strings.TrimSpace(s)
	if s == "" {
		return ""
	}
	var b strings.Builder
	count := 0
	prevSpace := false
	for _, r := range s {
		if r == '\n' || r == '\r' || r == '\t' {
			r = ' '
		}
		if r == ' ' {
			if prevSpace {
				continue
			}
			prevSpace = true
		} else {
			prevSpace = false
		}
		if count >= maxRunes {
			b.WriteString("…")
			break
		}
		b.WriteRune(r)
		count++
	}
	return b.String()
}

func (s *server) startTurn(transport string, reqBody []byte) *turnTracker {
	now := time.Now()
	t := &turnTracker{
		srv:   s,
		start: now,
		rec: turnRecord{
			TS:         now.UTC().Format(time.RFC3339Nano),
			UnixTS:     float64(now.UnixMilli()) / 1000.0,
			Transport:  transport,
			FirstField: "none",
		},
	}

	var req struct {
		Messages []struct {
			Role             string          `json:"role"`
			Content          json.RawMessage `json:"content"`
			ReasoningContent string          `json:"reasoning_content"`
		} `json:"messages"`
		Temperature        *float64 `json:"temperature"`
		PresencePenalty    *float64 `json:"presence_penalty"`
		CachePrompt        *bool    `json:"cache_prompt"`
		ChatTemplateKwargs struct {
			EnableThinking   *bool  `json:"enable_thinking"`
			ReasoningEffort  string `json:"reasoning_effort"`
			PreserveThinking *bool  `json:"preserve_thinking"`
		} `json:"chat_template_kwargs"`
	}
	if json.Unmarshal(reqBody, &req) == nil {
		t.rec.NMessages = len(req.Messages)
		t.rec.Temperature = req.Temperature
		t.rec.PresencePenalty = req.PresencePenalty
		t.rec.CachePrompt = req.CachePrompt
		t.rec.EnableThinking = req.ChatTemplateKwargs.EnableThinking
		t.rec.ReasoningEffort = req.ChatTemplateKwargs.ReasoningEffort
		t.rec.PreserveThinking = req.ChatTemplateKwargs.PreserveThinking

		var lastUser string
		for _, m := range req.Messages {
			switch m.Role {
			case "system":
				t.rec.HasSystem = true
			case "assistant":
				t.rec.PriorAssistant++
				if strings.TrimSpace(m.ReasoningContent) != "" {
					t.rec.PriorWithReasoning++
				}
			case "user":
				var txt string
				if json.Unmarshal(m.Content, &txt) == nil {
					lastUser = txt
				}
			}
		}
		t.rec.PromptPreview = truncatePreview(lastUser, 120)
	}
	return t
}

func (t *turnTracker) observeSSELine(line []byte) {
	trimmed := bytes.TrimSpace(line)
	if !bytes.HasPrefix(trimmed, []byte("data:")) {
		return
	}
	payload := bytes.TrimSpace(trimmed[5:])
	if len(payload) == 0 || bytes.Equal(payload, []byte("[DONE]")) {
		return
	}
	t.observeChunk(payload)
}

func (t *turnTracker) observeChunk(payload []byte) {
	var ev struct {
		Choices []struct {
			Delta struct {
				ReasoningContent string `json:"reasoning_content"`
				Content          string `json:"content"`
			} `json:"delta"`
			FinishReason string `json:"finish_reason"`
		} `json:"choices"`
		Timings *struct {
			PromptN            int     `json:"prompt_n"`
			CacheN             int     `json:"cache_n"`
			PredictedN         int     `json:"predicted_n"`
			PromptPerSecond    float64 `json:"prompt_per_second"`
			PredictedPerSecond float64 `json:"predicted_per_second"`
			DraftN             int     `json:"draft_n"`
			DraftNAccepted     int     `json:"draft_n_accepted"`
		} `json:"timings"`
	}
	if json.Unmarshal(payload, &ev) != nil {
		return
	}
	now := time.Now()
	if ev.Timings != nil {
		t.rec.PromptN = ev.Timings.PromptN
		t.rec.CacheN = ev.Timings.CacheN
		t.rec.PredictedN = ev.Timings.PredictedN
		t.rec.PromptTPS = ev.Timings.PromptPerSecond
		t.rec.PredictedTPS = ev.Timings.PredictedPerSecond
		t.rec.DraftN = ev.Timings.DraftN
		t.rec.DraftAcc = ev.Timings.DraftNAccepted
	}
	if len(ev.Choices) == 0 {
		return
	}
	c0 := ev.Choices[0]
	if c0.FinishReason != "" {
		t.rec.FinishReason = c0.FinishReason
	}
	if rc := c0.Delta.ReasoningContent; rc != "" {
		if t.firstTokAt.IsZero() {
			t.firstTokAt = now
		}
		if t.thinkStart.IsZero() {
			t.thinkStart = now
		}
		t.thinkEnd = now
		if t.rec.FirstField == "none" {
			t.rec.FirstField = "reasoning_content"
		}
		t.rec.ReasoningChunks++
		t.rec.ReasoningChars += len([]rune(rc))
		if t.firstR.Len() < 160 {
			t.firstR.WriteString(rc)
		}
	}
	if cc := c0.Delta.Content; cc != "" {
		if t.firstTokAt.IsZero() {
			t.firstTokAt = now
		}
		if !t.thinkStart.IsZero() && t.rec.ContentChunks == 0 {
			t.thinkEnd = now
		}
		if t.rec.FirstField == "none" {
			t.rec.FirstField = "content"
		}
		t.rec.ContentChunks++
		t.rec.ContentChars += len([]rune(cc))
		if t.firstC.Len() < 160 {
			t.firstC.WriteString(cc)
		}
		if strings.Contains(cc, "<think>") || strings.Contains(cc, "</think>") {
			t.rec.InlineThinkTag = true
		}
	}
}

func (t *turnTracker) finish(cancelled bool, errMsg string) {
	if t.finished {
		return
	}
	t.finished = true
	now := time.Now()
	t.rec.Cancelled = cancelled
	t.rec.Error = errMsg
	t.rec.DurationMs = float64(now.Sub(t.start).Microseconds()) / 1000.0
	if !t.firstTokAt.IsZero() {
		t.rec.TTFTMs = float64(t.firstTokAt.Sub(t.start).Microseconds()) / 1000.0
	}
	if !t.thinkStart.IsZero() && !t.thinkEnd.IsZero() {
		t.rec.ThinkMs = float64(t.thinkEnd.Sub(t.thinkStart).Microseconds()) / 1000.0
	}
	t.rec.FirstReasoning = truncatePreview(t.firstR.String(), 80)
	t.rec.FirstContent = truncatePreview(t.firstC.String(), 80)

	thinkRequested := (t.rec.EnableThinking != nil && *t.rec.EnableThinking) ||
		(t.rec.EnableThinking == nil && t.rec.ReasoningEffort != "" && t.rec.ReasoningEffort != "off")
	if thinkRequested && t.rec.ReasoningChars == 0 && !t.rec.InlineThinkTag && t.rec.ContentChars > 0 {
		t.rec.SkippedThinking = true
	}

	effort := t.rec.ReasoningEffort
	if effort == "" {
		if t.rec.EnableThinking != nil && !*t.rec.EnableThinking {
			effort = "off"
		} else if t.rec.EnableThinking != nil && *t.rec.EnableThinking {
			effort = "default"
		} else {
			effort = "unset"
		}
	}
	tempStr := "unset"
	if t.rec.Temperature != nil {
		tempStr = strings.TrimRight(strings.TrimRight(jsonFloat(*t.rec.Temperature), "0"), ".")
		if tempStr == "" {
			tempStr = "0"
		}
	}

	tag := "[TURN]"
	if t.rec.SkippedThinking {
		tag = "[TURN][NO-THINK]"
	}
	log.Printf("%s %s effort=%s msgs=%d prior_rc=%d/%d temp=%s first=%s rc_chars=%d c_chars=%d pp=%d+%dc tok=%d tps=%.1f finish=%s cancel=%v prompt=%q",
		tag, t.rec.Transport, effort, t.rec.NMessages, t.rec.PriorWithReasoning, t.rec.PriorAssistant,
		tempStr, t.rec.FirstField, t.rec.ReasoningChars, t.rec.ContentChars,
		t.rec.PromptN, t.rec.CacheN, t.rec.PredictedN, t.rec.PredictedTPS,
		t.rec.FinishReason, t.rec.Cancelled, truncatePreview(t.rec.PromptPreview, 64))

	t.srv.appendTurnLog(&t.rec)
}

func jsonFloat(v float64) string {
	b, _ := json.Marshal(v)
	return string(b)
}

func (s *server) appendTurnLog(rec *turnRecord) {
	if s.turnsLogPath == "" {
		return
	}
	line, err := json.Marshal(rec)
	if err != nil {
		return
	}
	line = append(line, '\n')

	s.turnsMu.Lock()
	defer s.turnsMu.Unlock()
	f, err := os.OpenFile(s.turnsLogPath, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o644)
	if err != nil {
		log.Printf("framechat: turns log open error: %v", err)
		return
	}
	_, _ = f.Write(line)
	_ = f.Close()
}
