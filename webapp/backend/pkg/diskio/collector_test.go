package diskio

import (
	"strings"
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

	// No history after baseline alone.
	require.Nil(t, c.GetForDevice("sda"))
	require.Nil(t, c.GetForDevice("nvme0"))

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
