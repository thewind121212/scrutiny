package diskio

import (
	"bufio"
	"io"
	"math"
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
)

var nvmeControllerRegex = regexp.MustCompile(`^nvme\d+$`)

// RawCounters holds raw cumulative counters parsed from a single /proc/diskstats line.
type RawCounters struct {
	Name           string
	ReadsCompleted uint64
	SectorsRead    uint64
	WritesCompleted uint64
	SectorsWritten uint64
	IOTimeMs       uint64
}

// Sample represents instantaneous disk I/O metrics for one sampling interval.
type Sample struct {
	Timestamp       time.Time `json:"timestamp"`
	ReadBytesPerSec float64   `json:"read_bytes_per_sec"`
	WriteBytesPerSec float64  `json:"write_bytes_per_sec"`
	ReadIOPS        float64   `json:"read_iops"`
	WriteIOPS       float64   `json:"write_iops"`
	UtilizationPct  float64   `json:"utilization_pct"`
	TotalReadBytes  uint64    `json:"total_read_bytes"`
	TotalWriteBytes uint64    `json:"total_write_bytes"`
}

// DeviceIO holds current metrics and recent history for a Scrutiny device.
type DeviceIO struct {
	DeviceName   string   `json:"device_name"`
	BlockDevices []string `json:"block_devices"`
	Current      *Sample  `json:"current"`
	History      []Sample `json:"history"`
}

// Collector periodically samples /proc/diskstats and retains an in-memory ring buffer.
type Collector struct {
	procPath   string
	interval   time.Duration
	maxHistory int

	mu           sync.RWMutex
	prevCounters map[string]RawCounters
	prevTime     time.Time
	history      map[string][]Sample

	stopOnce sync.Once
	stopCh   chan struct{}
}

// NewCollector creates a Collector with sensible defaults for /proc/diskstats.
func NewCollector() *Collector {
	return NewCollectorWithOptions(defaultProcDiskStatsPath, defaultSampleInterval, defaultMaxHistory)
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
		procPath:     procPath,
		interval:     interval,
		maxHistory:   maxHistory,
		prevCounters: make(map[string]RawCounters),
		history:      make(map[string][]Sample),
		stopCh:       make(chan struct{}),
	}
}

// Start launches the background sampling goroutine.
func (c *Collector) Start() {
	// Capture baseline counters immediately so the first tick produces real deltas.
	c.sampleOnce(time.Now())

	go func() {
		// Take one fast initial sample after 500ms so newly started servers have live numbers right away.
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
			c.sampleOnce(t)
		}

		ticker := time.NewTicker(c.interval)
		defer ticker.Stop()

		for {
			select {
			case <-c.stopCh:
				return
			case t := <-ticker.C:
				c.sampleOnce(t)
			}
		}
	}()
}

// Stop halts the background sampling goroutine.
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

func (c *Collector) sampleOnce(now time.Time) {
	f, err := os.Open(c.procPath)
	if err != nil {
		return
	}
	defer f.Close()

	counters, err := ParseDiskStats(f)
	if err != nil {
		return
	}
	c.recordCounters(counters, now)
}

func (c *Collector) recordCounters(counters map[string]RawCounters, now time.Time) {
	c.mu.Lock()
	defer c.mu.Unlock()

	if !c.prevTime.IsZero() {
		elapsedSec := now.Sub(c.prevTime).Seconds()
		elapsedMs := elapsedSec * 1000.0
		if elapsedSec > 0 {
			for name, curr := range counters {
				prev, ok := c.prevCounters[name]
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

				hist := append(c.history[name], sample)
				if len(hist) > c.maxHistory {
					hist = hist[len(hist)-c.maxHistory:]
				}
				c.history[name] = hist
			}
		}
	}

	c.prevCounters = counters
	c.prevTime = now
}

// GetForDevice returns current and recent I/O samples matching a Scrutiny device name
// (e.g. "sda" -> ["sda"], or NVMe controller "nvme0" -> ["nvme0n1", ...]).
func (c *Collector) GetForDevice(deviceName string) *DeviceIO {
	cleanName := strings.TrimPrefix(strings.TrimSpace(deviceName), "/dev/")
	if cleanName == "" {
		return nil
	}

	c.mu.RLock()
	defer c.mu.RUnlock()

	matched := matchBlockDevices(cleanName, c.history)
	if len(matched) == 0 {
		return nil
	}

	if len(matched) == 1 {
		hist := c.history[matched[0]]
		if len(hist) == 0 {
			return nil
		}
		histCopy := make([]Sample, len(hist))
		copy(histCopy, hist)
		curr := histCopy[len(histCopy)-1]
		return &DeviceIO{
			DeviceName:   cleanName,
			BlockDevices: matched,
			Current:      &curr,
			History:      histCopy,
		}
	}

	// Multiple namespaces under one NVMe controller: align from the newest sample backward and aggregate.
	minLen := len(c.history[matched[0]])
	for _, dev := range matched[1:] {
		if l := len(c.history[dev]); l < minLen {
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
			devHist := c.history[dev]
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
		DeviceName:   cleanName,
		BlockDevices: matched,
		Current:      &curr,
		History:      agg,
	}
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
