package server

import (
	"context"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"io"
	"net/http"
	"strings"

	"github.com/coder/websocket"

	"vocat/internal/device"
	"vocat/internal/store"
)

const maxCallMediaMessage = 16 << 10

type callMediaStream interface {
	ReadPCM(ctx context.Context) ([]int16, error)
	WritePCM(samples []int16) error
}

// CellularCallMediaController opens a USB PCM audio stream on a cellular modem.
type CellularCallMediaController interface {
	OpenCellularCallMedia(ctx context.Context, id string) (device.CallMediaSession, error)
}

// handleCallMedia upgrades an authenticated same-origin request to a binary
// PCM bridge. Each WebSocket message contains little-endian signed 16-bit,
// 8 kHz, mono samples.
func (s *Server) handleCallMedia(w http.ResponseWriter, r *http.Request, config store.Device) bool {
	if !requireMethod(w, r, http.MethodGet) {
		return true
	}
	transport := s.callTransport(config.ID)
	callID := strings.TrimSpace(r.URL.Query().Get("call_id"))
	if callID == "" || len(callID) > 256 {
		writeError(w, http.StatusBadRequest, "invalid_call_id", "call_id is required")
		return true
	}

	var media callMediaStream
	var closeMedia func()
	if transport == "vowifi" {
		controller, ok := s.vowifi.(VoWiFiCallMediaController)
		if !ok {
			writeError(w, http.StatusNotImplemented, "call_media_unavailable", "the active IMS session does not expose RTP media")
			return true
		}
		vowifiMedia, err := controller.CallMedia(r.Context(), config.ID, callID)
		if err != nil {
			writeError(w, http.StatusConflict, "call_media_unavailable", err.Error())
			return true
		}
		media = vowifiMedia
	} else {
		_, physicalID, present := s.physicalForConfig(config)
		if !present {
			writeError(w, http.StatusNotFound, "device_not_found", "physical device is not connected")
			return true
		}
		controller, ok := s.devices.(CellularCallMediaController)
		if !ok {
			writeError(w, http.StatusNotImplemented, "call_media_unavailable", "browser audio is not supported by this device controller")
			return true
		}
		cellMedia, err := controller.OpenCellularCallMedia(r.Context(), physicalID)
		if err != nil {
			writeError(w, http.StatusConflict, "call_media_unavailable", err.Error())
			return true
		}
		media = cellMedia
		closeMedia = func() { _ = cellMedia.Close() }
	}
	if closeMedia != nil {
		defer closeMedia()
	}
	connection, err := websocket.Accept(w, r, &websocket.AcceptOptions{
		CompressionMode:    websocket.CompressionDisabled,
		InsecureSkipVerify: true,
	})
	if err != nil {
		s.logger.Warn("call media websocket accept failed", "device_id", config.ID, "call_id", callID, "error", err)
		return true
	}
	s.logger.Info("call media websocket connected", "device_id", config.ID, "call_id", callID, "transport", transport)
	connection.SetReadLimit(maxCallMediaMessage)
	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()
	defer connection.Close(websocket.StatusNormalClosure, "call media closed")

	downlink := make(chan error, 1)
	go func() {
		defer cancel()
		loggedDownlink := false
		for {
			samples, readErr := media.ReadPCM(ctx)
			if readErr != nil {
				downlink <- readErr
				return
			}
			payload := make([]byte, len(samples)*2)
			for index, sample := range samples {
				binary.LittleEndian.PutUint16(payload[index*2:], uint16(sample))
			}
			if !loggedDownlink {
				loggedDownlink = true
				previewLen := min(16, len(payload))
				s.logger.Info("call media downlink PCM active",
					"device_id", config.ID, "call_id", callID,
					"samples", len(samples), "preview_hex", hex.EncodeToString(payload[:previewLen]))
			}
			if writeErr := connection.Write(ctx, websocket.MessageBinary, payload); writeErr != nil {
				downlink <- writeErr
				return
			}
		}
	}()

	loggedUplink := false
	for {
		select {
		case err := <-downlink:
			if !errors.Is(err, context.Canceled) && !errors.Is(err, io.EOF) {
				s.logger.Debug("call media downlink closed", "device_id", config.ID, "call_id", callID, "error", err)
			}
			return true
		default:
		}
		messageType, payload, readErr := connection.Read(ctx)
		if readErr != nil {
			return true
		}
		if messageType != websocket.MessageBinary || len(payload) == 0 || len(payload)%2 != 0 {
			continue
		}
		if !loggedUplink {
			loggedUplink = true
			s.logger.Info("call media uplink PCM active", "device_id", config.ID, "call_id", callID, "bytes", len(payload))
		}
		samples := make([]int16, len(payload)/2)
		for index := range samples {
			samples[index] = int16(binary.LittleEndian.Uint16(payload[index*2:]))
		}
		if err := media.WritePCM(samples); err != nil {
			return true
		}
	}
}
