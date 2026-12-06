package diskio

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
)

func TestParseDiskStats(t *testing.T) {
	raw := ` 259       0 nvme0n1 100 10 2000 50 200 20 4000 80 0 120 130 0 0 0 0 5 10
 259       1 nvme0n1p1 50 5 1000 25 100 10 2000 40 0 60 65 0 0 0 0 2 5
   8       0 sda 300 0 6000 100 400 0 8000 200 0 250 300 0 0 0 0 0 0
`
	counters, err := ParseDiskStats(strings.NewReader(raw))
	require.NoError(t, err)
	require.Contains(t, counters, "nvme0n1")
	require.Contains(t, counters, "sda")

	require.Equal(t, uint64(100), counters["nvme0n1"].ReadsCompleted)
	require.Equal(t, uint64(2000), counters["nvme0n1"].SectorsRead)
	require.Equal(t, uint64(200), counters["nvme0n1"].WritesCompleted)
	require.Equal(t, uint64(4000), counters["nvme0n1"].SectorsWritten)
	require.Equal(t, uint64(120), counters["nvme0n1"].IOTimeMs)
}

func TestCollectorDeltasAndNvmeNamespaceMatching(t *testing.T) {
	c := NewCollectorWithOptions("/nonexistent", 2*time.Second, 3)

	t0 := time.Date(2026, 12, 6, 12, 0, 0, 0, time.UTC)
	c.recordCounters(map[string]RawCounters{
		"sda":       {Name: "sda", ReadsCompleted: 100, SectorsRead: 1000, WritesCompleted: 200, SectorsWritten: 2000, IOTimeMs: 1000},
		"nvme0n1":   {Name: "nvme0n1", ReadsCompleted: 500, SectorsRead: 10000, WritesCompleted: 600, SectorsWritten: 20000, IOTimeMs: 2000},
		"nvme0n1p1": {Name: "nvme0n1p1", ReadsCompleted: 500, SectorsRead: 10000, WritesCompleted: 600, SectorsWritten: 20000, IOTimeMs: 2000},
	}, t0)

	// Baseline alone: device is present (online=true) with no delta samples yet.
	sdaInit := c.GetForDevice("sda")
	require.NotNil(t, sdaInit)
	require.True(t, sdaInit.Online)
	require.Nil(t, sdaInit.Current)
	nvmeInit := c.GetForDevice("nvme0")
	require.NotNil(t, nvmeInit)
	require.True(t, nvmeInit.Online)
	require.Nil(t, nvmeInit.Current)

	// Advance 2 seconds: sda reads 2048 sectors (1 MiB -> 512 KiB/s), writes 4096 sectors (2 MiB -> 1 MiB/s), 500ms IO -> 25% util.
	t1 := t0.Add(2 * time.Second)
	c.recordCounters(map[string]RawCounters{
		"sda":       {Name: "sda", ReadsCompleted: 120, SectorsRead: 3048, WritesCompleted: 240, SectorsWritten: 6096, IOTimeMs: 1500},
		"nvme0n1":   {Name: "nvme0n1", ReadsCompleted: 600, SectorsRead: 14096, WritesCompleted: 800, SectorsWritten: 28192, IOTimeMs: 3000},
		"nvme0n1p1": {Name: "nvme0n1p1", ReadsCompleted: 600, SectorsRead: 14096, WritesCompleted: 800, SectorsWritten: 28192, IOTimeMs: 3000},
	}, t1)

	sda := c.GetForDevice("/dev/sda")
	require.NotNil(t, sda)
	require.Equal(t, []string{"sda"}, sda.BlockDevices)
	require.InDelta(t, 524288.0, sda.Current.ReadBytesPerSec, 0.01)
	require.InDelta(t, 1048576.0, sda.Current.WriteBytesPerSec, 0.01)
	require.InDelta(t, 10.0, sda.Current.ReadIOPS, 0.01)
	require.InDelta(t, 20.0, sda.Current.WriteIOPS, 0.01)
	require.InDelta(t, 25.0, sda.Current.UtilizationPct, 0.01)

	// nvme0 controller name should match nvme0n1 and NOT include nvme0n1p1 partition.
	nvme := c.GetForDevice("nvme0")
	require.NotNil(t, nvme)
	require.Equal(t, []string{"nvme0n1"}, nvme.BlockDevices)
	require.InDelta(t, 1048576.0, nvme.Current.ReadBytesPerSec, 0.01)
	require.InDelta(t, 2097152.0, nvme.Current.WriteBytesPerSec, 0.01)
	require.InDelta(t, 50.0, nvme.Current.ReadIOPS, 0.01)
	require.InDelta(t, 100.0, nvme.Current.WriteIOPS, 0.01)
	require.InDelta(t, 50.0, nvme.Current.UtilizationPct, 0.01)

	// Ring buffer cap (maxHistory = 3).
	for i := 2; i <= 5; i++ {
		c.recordCounters(map[string]RawCounters{
			"sda": {Name: "sda", ReadsCompleted: uint64(120 + i*10), SectorsRead: uint64(3048 + i*100), WritesCompleted: uint64(240 + i*10), SectorsWritten: uint64(6096 + i*100), IOTimeMs: uint64(1500 + i*100)},
		}, t0.Add(time.Duration(i*2)*time.Second))
	}
	sdaAfter := c.GetForDevice("sda")
	require.Len(t, sdaAfter.History, 3)
}

func TestMultiHostIsolationAndRemotePolling(t *testing.T) {
	var callCount int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		user, pass, ok := r.BasicAuth()
		if !ok || user != "home" || pass != "secret-token-1234" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		n := atomic.AddInt32(&callCount, 1)
		if n == 1 {
			fmt.Fprintln(w, " 259       0 nvme0n1 100 0 1000 0 200 0 2000 0 0 100 0 0 0 0 0 0 0")
		} else {
			fmt.Fprintln(w, " 259       0 nvme0n1 140 0 5096 0 260 0 10192 0 0 500 0 0 0 0 0 0 0")
		}
	}))
	defer srv.Close()

	agents := ParseRemoteAgents(fmt.Sprintf(`[{"host_id":"razer","url":"%s","token":"secret-token-1234"}]`, srv.URL))
	require.Len(t, agents, 1)
	require.Equal(t, "razer", agents[0].HostID)
	require.Equal(t, "home", agents[0].User)

	c := NewCollectorWithOptions("/nonexistent", 2*time.Second, 10)
	c.localHostID = "lenovo"

	now := time.Now()
	// Local host (lenovo) has nvme0 with tiny traffic
	c.recordCountersForHost("", map[string]RawCounters{
		"nvme0n1": {Name: "nvme0n1", ReadsCompleted: 10, SectorsRead: 100, WritesCompleted: 10, SectorsWritten: 100, IOTimeMs: 10},
	}, now.Add(-2*time.Second))
	c.recordCountersForHost("", map[string]RawCounters{
		"nvme0n1": {Name: "nvme0n1", ReadsCompleted: 12, SectorsRead: 104, WritesCompleted: 12, SectorsWritten: 104, IOTimeMs: 20},
	}, now)

	// Remote host (razer) polls over HTTP basic auth
	c.sampleRemoteOnce(agents[0], now.Add(-2*time.Second))
	c.sampleRemoteOnce(agents[0], now)

	localIO := c.GetForHostDevice("lenovo", "nvme0")
	require.NotNil(t, localIO)
	require.InDelta(t, 1024.0, localIO.Current.ReadBytesPerSec, 0.01)

	razerIO := c.GetForHostDevice("razer", "nvme0")
	require.NotNil(t, razerIO)
	require.Equal(t, "razer", razerIO.HostID)
	require.Equal(t, []string{"nvme0n1"}, razerIO.BlockDevices)
	require.InDelta(t, 1048576.0, razerIO.Current.ReadBytesPerSec, 0.01)
	require.InDelta(t, 2097152.0, razerIO.Current.WriteBytesPerSec, 0.01)

	// Unknown remote host must NOT receive local Lenovo stats
	require.Nil(t, c.GetForHostDevice("other-host", "nvme0"))
}

func TestRemovableDriveUnplugAndReplug(t *testing.T) {
	c := NewCollectorWithOptions("/nonexistent", 2*time.Second, 10)
	now := time.Now()

	// Plugged in on razer (nvme0n1 + mmcblk0)
	c.recordCountersForHost("razer", map[string]RawCounters{
		"nvme0n1": {Name: "nvme0n1", ReadsCompleted: 10, SectorsRead: 100, WritesCompleted: 10, SectorsWritten: 100, IOTimeMs: 10},
		"mmcblk0": {Name: "mmcblk0", ReadsCompleted: 10, SectorsRead: 200, WritesCompleted: 20, SectorsWritten: 400, IOTimeMs: 20},
	}, now.Add(-4*time.Second))
	c.recordCountersForHost("razer", map[string]RawCounters{
		"nvme0n1": {Name: "nvme0n1", ReadsCompleted: 12, SectorsRead: 104, WritesCompleted: 12, SectorsWritten: 104, IOTimeMs: 20},
		"mmcblk0": {Name: "mmcblk0", ReadsCompleted: 20, SectorsRead: 2248, WritesCompleted: 30, SectorsWritten: 4496, IOTimeMs: 120},
	}, now.Add(-2*time.Second))

	plugged := c.GetForHostDevice("razer", "mmcblk0")
	require.NotNil(t, plugged)
	require.True(t, plugged.Online)
	require.True(t, plugged.HostOnline)
	require.NotNil(t, plugged.Current)
	require.Greater(t, plugged.Current.WriteBytesPerSec, 0.0)

	// Unplug mmcblk0 (only nvme0n1 remains in /proc/diskstats)
	c.recordCountersForHost("razer", map[string]RawCounters{
		"nvme0n1": {Name: "nvme0n1", ReadsCompleted: 14, SectorsRead: 108, WritesCompleted: 14, SectorsWritten: 108, IOTimeMs: 30},
	}, now)

	unplugged := c.GetForHostDevice("razer", "mmcblk0")
	require.NotNil(t, unplugged)
	require.False(t, unplugged.Online)
	require.True(t, unplugged.HostOnline)
	require.Nil(t, unplugged.Current)
	require.Empty(t, unplugged.History)
}
