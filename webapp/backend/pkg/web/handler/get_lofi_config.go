package handler

import (
	"net/http"
	"os"
	"strings"

	"github.com/gin-gonic/gin"
)

// GetLofiConfig returns optional UI integration URLs (configured via environment variables)
// and the authenticated user header forwarded by the reverse proxy (if any).
func GetLofiConfig(c *gin.Context) {
	c.JSON(http.StatusOK, gin.H{
		"success": true,
		"data": map[string]interface{}{
			"auth_url":   strings.TrimRight(strings.TrimSpace(os.Getenv("LOFI_AUTH_URL")), "/"),
			"home_url":   strings.TrimRight(strings.TrimSpace(os.Getenv("LOFI_HOME_URL")), "/"),
			"scenes_url": strings.TrimRight(strings.TrimSpace(os.Getenv("LOFI_SCENES_URL")), "/"),
			"user":       strings.TrimSpace(c.GetHeader("Remote-User")),
		},
	})
}
