package handler

import (
	"net/http"

	"github.com/analogj/scrutiny/webapp/backend/pkg/database"
	"github.com/analogj/scrutiny/webapp/backend/pkg/diskio"
	"github.com/gin-gonic/gin"
	"github.com/gofrs/uuid/v5"
	"github.com/sirupsen/logrus"
)

func GetDevicesSummaryIO(c *gin.Context) {
	logger := c.MustGet("LOGGER").(*logrus.Entry)
	deviceRepo := c.MustGet("DEVICE_REPOSITORY").(database.DeviceRepo)
	collector, _ := c.Get("DISK_IO_COLLECTOR")
	ioCollector, ok := collector.(*diskio.Collector)
	if !ok || ioCollector == nil {
		c.JSON(http.StatusOK, gin.H{
			"success": true,
			"data": map[string]interface{}{
				"io": map[string]*diskio.DeviceIO{},
			},
		})
		return
	}

	devices, err := deviceRepo.GetDevices(c)
	if err != nil {
		logger.Errorln("An error occurred while retrieving devices for disk I/O", err)
		c.JSON(http.StatusInternalServerError, gin.H{"success": false})
		return
	}

	result := make(map[string]*diskio.DeviceIO, len(devices))
	for _, dev := range devices {
		if stats := ioCollector.GetForHostDevice(dev.HostId, dev.DeviceName); stats != nil {
			result[dev.ScrutinyUUID.String()] = stats
		}
	}

	c.JSON(http.StatusOK, gin.H{
		"success": true,
		"data": map[string]interface{}{
			"io": result,
		},
	})
}

func GetDeviceIO(c *gin.Context) {
	logger := c.MustGet("LOGGER").(*logrus.Entry)
	deviceRepo := c.MustGet("DEVICE_REPOSITORY").(database.DeviceRepo)
	scrutinyUUID, err := uuid.FromString(c.Param("scrutiny_uuid"))
	if err != nil {
		logger.Errorln("Invalid scrutiny uuid", err)
		c.JSON(http.StatusBadRequest, gin.H{"success": false})
		return
	}

	device, err := deviceRepo.GetDeviceDetails(c, scrutinyUUID)
	if err != nil {
		logger.Errorln("An error occurred while retrieving device details for disk I/O", err)
		c.JSON(http.StatusInternalServerError, gin.H{"success": false})
		return
	}

	collector, _ := c.Get("DISK_IO_COLLECTOR")
	ioCollector, ok := collector.(*diskio.Collector)
	var stats *diskio.DeviceIO
	if ok && ioCollector != nil {
		stats = ioCollector.GetForHostDevice(device.HostId, device.DeviceName)
	}

	c.JSON(http.StatusOK, gin.H{
		"success": true,
		"data": map[string]interface{}{
			"io": stats,
		},
	})
}
