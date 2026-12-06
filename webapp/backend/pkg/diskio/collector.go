package diskio

import (
	"bufio"
	"encoding/json"
	"io"
	"math"
	"net/http"
	"os"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	// Linux /proc/diskstats always reports sectors in 512-byte units.
	sectorSizeBytes = 512

	defaultProcDiskStatsPath = "/proc/diskstats"
	defaultSampleInterval    = 2 * time.Second
	defaultMaxHistory        = 180 // 6 minutes at 2s intervals
	defaultRemoteTimeout     = 1500 * time.Millisecond
	defaultStaleAfter        = 15 * time.Second
)

var nvmeControllerRegex = regexp.MustCompile(`^nvme\d+$`)

// RemoteAgent defines a remote host exposing raw Linux /proc/diskstats over HTTP (e.g. home-lofi host-agent).
type RemoteAgent struct {
	HostID string `json:"host_id"`
	Name   string `json:"name,omitempty"` // fallback alias if host_id is omitted
	URL    string `json:"url"`
	User   string `json:"user,omitempty"`
	Token  string `json:"token,omitempty"`
}

// RawCounters holds raw cumulative counters parsed from a single /proc/diskstats line.
type RawCounters struct {
	Name            string
	ReadsCompleted  uint64
	SectorsRead     uint64
	WritesCompleted uint64
	SectorsWritten  uint64
	IOTimeMs        uint64
}

// Sample represents instantaneous disk I/O metrics for one sampling interval.
type Sample struct {
	Timestamp        time.Time `json:"timestamp"`
	ReadBytesPerSec  float64   `json:"read_bytes_per_sec"`
	WriteBytesPerSec float64   `json:"write_bytes_per_sec"`
	ReadIOPS         float64   `json:"read_iops"`
	WriteIOPS        float64   `json:"write_iops"`
	UtilizationPct   float64   `json:"utilization_pct"`
	TotalReadBytes   uint64    `json:"total_read_bytes"`
	TotalWriteBytes  uint64    `json:"total_write_bytes"`
}

// DeviceIO holds current metrics and recent history for a Scrutiny device.
type DeviceIO struct {
	HostID       string   `json:"host_id,omitempty"`
	DeviceName   string   `json:"device_name"`
	BlockDevices []string `json:"block_devices"`
	Online       bool     `json:"online"`
	HostOnline   bool     `json:"host_online"`
	Current      *Sample  `json:"current"`
	History      []Sample `json:"history"`
}

type hostState struct {
	prevCounters map[string]RawCounters
	present      map[string]bool
	prevTime     time.Time
	lastSuccess  time.Time
	history      map[string][]Sample
}

func newHostState() *hostState {
	return &hostState{
		prevCounters: make(map[string]RawCounters),
		present:      make(map[string]bool),
		history:      make(map[string][]Sample),
	}
}

// Collector periodically samples local /proc/diskstats and optional remote host agents,
// keeping per-host in-memory ring buffers.
type Collector struct {
	procPath    string
	localHostID string
	remoteAgents []RemoteAgent
	interval    time.Duration
	maxHistory  int
	staleAfter  time.Duration
	httpClient  *http.Client

	mu    sync.RWMutex
	hosts map[string]*hostState

	stopOnce sync.Once
	stopCh   chan struct{}
}

// NewCollector creates a local-only Collector with sensible defaults for /proc/diskstats.
func NewCollector() *Collector {
	return NewCollectorWithOptions(defaultProcDiskStatsPath, defaultSampleInterval, defaultMaxHistory)
}

// NewCollectorFromEnv creates a Collector configured via LOFI_LOCAL_HOST_ID and LOFI_REMOTE_IO_AGENTS.
func NewCollectorFromEnv() *Collector {
	c := NewCollector()
	c.localHostID = normalizeHostKey(os.Getenv("LOFI_LOCAL_HOST_ID"))
	if raw := strings.TrimSpace(os.Getenv("LOFI_REMOTE_IO_AGENTS")); raw != "" {
		c.remoteAgents = ParseRemoteAgents(raw)
	}
	return c
}

// NewCollectorWithOptions creates a Collector with custom path, sampling interval, and history cap.
func NewCollectorWithOptions(procPath string, interval time.Duration, maxHistory int) *Collector {
	if procPath == "" {
		procPath = defaultProcDiskStatsPath
	}
	if interval <= 0 {
		interval = defaultSampleInterval
	}
	if maxHistory <= 0 {
		maxHistory = defaultMaxHistory
	}
	return &Collector{
		procPath:   procPath,
		interval:   interval,
		maxHistory: maxHistory,
		staleAfter: defaultStaleAfter,
		httpClient: &http.Client{Timeout: defaultRemoteTimeout},
		hosts:      make(map[string]*hostState),
		stopCh:     make(chan struct{}),
	}
}

// ParseRemoteAgents parses a JSON array of RemoteAgent definitions, dropping invalid entries.
func ParseRemoteAgents(raw string) []RemoteAgent {
	var parsed []RemoteAgent
	if err := json.Unmarshal([]byte(raw), &parsed); err != nil {
		return nil
	}
	var valid []RemoteAgent
	for _, a := range parsed {
		hostID := normalizeHostKey(a.HostID)
		if hostID == "" {
			hostID = normalizeHostKey(a.Name)
		}
		url := strings.TrimSpace(a.URL)
		if hostID == "" || (!strings.HasPrefix(url, "http://") && !strings.HasPrefix(url, "https://")) {
			continue
		}
		user := strings.TrimSpace(a.User)
		if user == "" {
			user = "home"
		}
		valid = append(valid, RemoteAgent{
			HostID: hostID,
			URL:    url,
			User:   user,
			Token:  a.Token,
		})
	}
	return valid
}

// Start launches the local sampling goroutine and one poller goroutine per configured remote agent.
func (c *Collector) Start() {
	// Capture local baseline immediately.
	c.sampleLocalOnce(time.Now())

	go c.runLoop(func(t time.Time) {
		c.sampleLocalOnce(t)
	})

	for _, agent := range c.remoteAgents {
		ag := agent
		c.sampleRemoteOnce(ag, time.Now())
		go c.runLoop(func(t time.Time) {
			c.sampleRemoteOnce(ag, t)
		})
	}
}

func (c *Collector) runLoop(fn func(time.Time)) {
	initDelay := 500 * time.Millisecond
	if c.interval < initDelay {
		initDelay = c.interval
	}
	initTimer := time.NewTimer(initDelay)
	select {
	case <-c.stopCh:
		initTimer.Stop()
		return
	case t := <-initTimer.C:
		fn(t)
	}

	ticker := time.NewTicker(c.interval)
	defer ticker.Stop()

	for {
		select {
		case <-c.stopCh:
			return
		case t := <-ticker.C:
			fn(t)
		}
	}
}

// Stop halts all background sampling goroutines.
func (c *Collector) Stop() {
	c.stopOnce.Do(func() {
		close(c.stopCh)
	})
}

// ParseDiskStats parses Linux /proc/diskstats content into a map keyed by block device name.
func ParseDiskStats(r io.Reader) (map[string]RawCounters, error) {
	result := make(map[string]RawCounters)
	scanner := bufio.NewScanner(r)
	for scanner.Scan() {
		fields := strings.Fields(scanner.Text())
		// Standard /proc/diskstats has at least 14 columns (major, minor, name, + 11 stats fields).
		if len(fields) < 14 {
			continue
		}
		name := fields[2]
		readsCompleted, err1 := strconv.ParseUint(fields[3], 10, 64)
		sectorsRead, err2 := strconv.ParseUint(fields[5], 10, 64)
		writesCompleted, err3 := strconv.ParseUint(fields[7], 10, 64)
		sectorsWritten, err4 := strconv.ParseUint(fields[9], 10, 64)
		ioTimeMs, err5 := strconv.ParseUint(fields[12], 10, 64)
		if err1 != nil || err2 != nil || err3 != nil || err4 != nil || err5 != nil {
			continue
		}
		result[name] = RawCounters{
			Name:            name,
			ReadsCompleted:  readsCompleted,
			SectorsRead:     sectorsRead,
			WritesCompleted: writesCompleted,
			SectorsWritten:  sectorsWritten,
			IOTimeMs:        ioTimeMs,
		}
	}
	if err := scanner.Err(); err != nil {
		return nil, err
	}
	return result, nil
}

func (c *Collector) sampleLocalOnce(now time.Time) {
	f, err := os.Open(c.procPath)
	if err != nil {
		return
	}
	defer f.Close()

	counters, err := ParseDiskStats(f)
	if err != nil {
		return
	}
	c.recordCountersForHost("", counters, now)
}

func (c *Collector) sampleRemoteOnce(agent RemoteAgent, now time.Time) {
	req, err := http.NewRequest(http.MethodGet, agent.URL, nil)
	if err != nil {
		return
	}
	if agent.Token != "" {
		req.SetBasicAuth(agent.User, agent.Token)
	}
	resp, err := c.httpClient.Do(req)
	if err != nil {
		return
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return
	}
	counters, err := ParseDiskStats(io.LimitReader(resp.Body, 512*1024))
	if err != nil || len(counters) == 0 {
		return
	}
	c.recordCountersForHost(agent.HostID, counters, now)
}

// recordCounters records counters into the local host bucket (kept for convenience in tests).
func (c *Collector) recordCounters(counters map[string]RawCounters, now time.Time) {
	c.recordCountersForHost("", counters, now)
}

func (c *Collector) recordCountersForHost(hostKey string, counters map[string]RawCounters, now time.Time) {
	key := normalizeHostKey(hostKey)

	c.mu.Lock()
	defer c.mu.Unlock()

	hs, ok := c.hosts[key]
	if !ok {
		hs = newHostState()
		c.hosts[key] = hs
	}

	if !hs.prevTime.IsZero() {
		elapsedSec := now.Sub(hs.prevTime).Seconds()
		elapsedMs := elapsedSec * 1000.0
		if elapsedSec > 0 {
			for name, curr := range counters {
				prev, ok := hs.prevCounters[name]
				if !ok {
					continue
				}
				dReads := safeDelta(curr.ReadsCompleted, prev.ReadsCompleted)
				dSectorsRead := safeDelta(curr.SectorsRead, prev.SectorsRead)
				dWrites := safeDelta(curr.WritesCompleted, prev.WritesCompleted)
				dSectorsWritten := safeDelta(curr.SectorsWritten, prev.SectorsWritten)
				dIOMs := safeDelta(curr.IOTimeMs, prev.IOTimeMs)

				utilPct := 0.0
				if elapsedMs > 0 {
					utilPct = (float64(dIOMs) / elapsedMs) * 100.0
					if utilPct > 100.0 {
						utilPct = 100.0
					}
				}

				sample := Sample{
					Timestamp:        now.UTC(),
					ReadBytesPerSec:  round2(float64(dSectorsRead*sectorSizeBytes) / elapsedSec),
					WriteBytesPerSec: round2(float64(dSectorsWritten*sectorSizeBytes) / elapsedSec),
					ReadIOPS:         round2(float64(dReads) / elapsedSec),
					WriteIOPS:        round2(float64(dWrites) / elapsedSec),
					UtilizationPct:   round2(utilPct),
					TotalReadBytes:   curr.SectorsRead * sectorSizeBytes,
					TotalWriteBytes:  curr.SectorsWritten * sectorSizeBytes,
				}

				hist := append(hs.history[name], sample)
				if len(hist) > c.maxHistory {
					hist = hist[len(hist)-c.maxHistory:]
				}
				hs.history[name] = hist
			}
		}
	}

	present := make(map[string]bool, len(counters))
	for name := range counters {
		present[name] = true
	}
	hs.present = present
	hs.prevCounters = counters
	hs.prevTime = now
	hs.lastSuccess = now
}

// GetForDevice returns current and recent I/O samples for a local device.
func (c *Collector) GetForDevice(deviceName string) *DeviceIO {
	return c.GetForHostDevice("", deviceName)
}

// GetForHostDevice returns current and recent I/O samples strictly scoped to the given hostID.
// Empty hostID or a hostID matching LOFI_LOCAL_HOST_ID queries the local host bucket.
func (c *Collector) GetForHostDevice(hostID, deviceName string) *DeviceIO {
	cleanName := strings.TrimPrefix(strings.TrimSpace(deviceName), "/dev/")
	if cleanName == "" {
		return nil
	}

	normHost := normalizeHostKey(hostID)
	bucketKey := normHost
	isRemote := false
	if normHost == "" || (c.localHostID != "" && normHost == c.localHostID) {
		bucketKey = ""
	} else {
		isRemote = true
	}

	c.mu.RLock()
	defer c.mu.RUnlock()

	hs, ok := c.hosts[bucketKey]
	if !ok || hs == nil {
		return nil
	}

	// If a remote host hasn't responded recently, report host offline and don't serve frozen stale rates.
	if isRemote && c.staleAfter > 0 && !hs.lastSuccess.IsZero() && time.Since(hs.lastSuccess) > c.staleAfter {
		return &DeviceIO{
			HostID:       strings.TrimSpace(hostID),
			DeviceName:   cleanName,
			BlockDevices: []string{},
			Online:       false,
			HostOnline:   false,
			Current:      nil,
			History:      []Sample{},
		}
	}

	// Check live presence from the latest /proc/diskstats snapshot so unplugged removable drives
	// (e.g. USB backup SSD / SD card) immediately flip to online=false instead of showing stale rates.
	presentMatched := matchPresentBlockDevices(cleanName, hs.present)
	if len(presentMatched) == 0 {
		return &DeviceIO{
			HostID:       strings.TrimSpace(hostID),
			DeviceName:   cleanName,
			BlockDevices: []string{},
			Online:       false,
			HostOnline:   true,
			Current:      nil,
			History:      []Sample{},
		}
	}

	matched := matchBlockDevices(cleanName, hs.history)
	if len(matched) == 0 {
		// Present right now (first baseline tick before first delta completes).
		return &DeviceIO{
			HostID:       strings.TrimSpace(hostID),
			DeviceName:   cleanName,
			BlockDevices: presentMatched,
			Online:       true,
			HostOnline:   true,
			Current:      nil,
			History:      []Sample{},
		}
	}

	// Only include block devices that are currently present.
	var activeMatched []string
	for _, dev := range matched {
		if hs.present[dev] {
			activeMatched = append(activeMatched, dev)
		}
	}
	if len(activeMatched) == 0 {
		return &DeviceIO{
			HostID:       strings.TrimSpace(hostID),
			DeviceName:   cleanName,
			BlockDevices: []string{},
			Online:       false,
			HostOnline:   true,
			Current:      nil,
			History:      []Sample{},
		}
	}
	matched = activeMatched

	if len(matched) == 1 {
		hist := hs.history[matched[0]]
		if len(hist) == 0 {
			return &DeviceIO{
				HostID:       strings.TrimSpace(hostID),
				DeviceName:   cleanName,
				BlockDevices: matched,
				Online:       true,
				HostOnline:   true,
				Current:      nil,
				History:      []Sample{},
			}
		}
		histCopy := make([]Sample, len(hist))
		copy(histCopy, hist)
		curr := histCopy[len(histCopy)-1]
		return &DeviceIO{
			HostID:       strings.TrimSpace(hostID),
			DeviceName:   cleanName,
			BlockDevices: matched,
			Online:       true,
			HostOnline:   true,
			Current:      &curr,
			History:      histCopy,
		}
	}

	// Multiple namespaces under one NVMe controller: align from the newest sample backward and aggregate.
	minLen := len(hs.history[matched[0]])
	for _, dev := range matched[1:] {
		if l := len(hs.history[dev]); l < minLen {
			minLen = l
		}
	}
	if minLen == 0 {
		return nil
	}

	agg := make([]Sample, minLen)
	for i := 0; i < minLen; i++ {
		var combined Sample
		for _, dev := range matched {
			devHist := hs.history[dev]
			s := devHist[len(devHist)-minLen+i]
			if combined.Timestamp.IsZero() {
				combined.Timestamp = s.Timestamp
			}
			combined.ReadBytesPerSec += s.ReadBytesPerSec
			combined.WriteBytesPerSec += s.WriteBytesPerSec
			combined.ReadIOPS += s.ReadIOPS
			combined.WriteIOPS += s.WriteIOPS
			if s.UtilizationPct > combined.UtilizationPct {
				combined.UtilizationPct = s.UtilizationPct
			}
			combined.TotalReadBytes += s.TotalReadBytes
			combined.TotalWriteBytes += s.TotalWriteBytes
		}
		combined.ReadBytesPerSec = round2(combined.ReadBytesPerSec)
		combined.WriteBytesPerSec = round2(combined.WriteBytesPerSec)
		combined.ReadIOPS = round2(combined.ReadIOPS)
		combined.WriteIOPS = round2(combined.WriteIOPS)
		combined.UtilizationPct = round2(combined.UtilizationPct)
		agg[i] = combined
	}

	curr := agg[len(agg)-1]
	return &DeviceIO{
		HostID:       strings.TrimSpace(hostID),
		DeviceName:   cleanName,
		BlockDevices: matched,
		Online:       true,
		HostOnline:   true,
		Current:      &curr,
		History:      agg,
	}
}

func normalizeHostKey(s string) string {
	return strings.ToLower(strings.TrimSpace(s))
}

func matchPresentBlockDevices(deviceName string, present map[string]bool) []string {
	if present[deviceName] {
		return []string{deviceName}
	}
	if nvmeControllerRegex.MatchString(deviceName) {
		nsRegex := regexp.MustCompile(`^` + regexp.QuoteMeta(deviceName) + `n\d+$`)
		var matched []string
		for name := range present {
			if nsRegex.MatchString(name) {
				matched = append(matched, name)
			}
		}
		sort.Strings(matched)
		return matched
	}
	return nil
}

func matchBlockDevices(deviceName string, history map[string][]Sample) []string {
	if hist, ok := history[deviceName]; ok && len(hist) > 0 {
		return []string{deviceName}
	}
	if nvmeControllerRegex.MatchString(deviceName) {
		nsRegex := regexp.MustCompile(`^` + regexp.QuoteMeta(deviceName) + `n\d+$`)
		var matched []string
		for name, hist := range history {
			if len(hist) > 0 && nsRegex.MatchString(name) {
				matched = append(matched, name)
			}
		}
		sort.Strings(matched)
		return matched
	}
	return nil
}

func safeDelta(curr, prev uint64) uint64 {
	if curr >= prev {
		return curr - prev
	}
	return 0
}

func round2(v float64) float64 {
	return math.Round(v*100) / 100
}
