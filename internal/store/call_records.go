package store

import (
	"context"
	"database/sql"
	"errors"
	"time"
)

type CallRecord struct {
	ID              int64  `json:"id"`
	DeviceID        string `json:"device_id"`
	DeviceName      string `json:"device_name"`
	LocalNumber     string `json:"local_number"`
	PeerNumber      string `json:"peer_number"`
	Direction       string `json:"direction"`
	Transport       string `json:"transport"`
	Status          string `json:"status"`
	StartedAt       int64  `json:"started_at"`
	EndedAt         int64  `json:"ended_at"`
	DurationSeconds int    `json:"duration_seconds"`
	RecordingFile   string `json:"recording_file"`
	RecordingBytes  int64  `json:"recording_bytes"`
	HasRecording    bool   `json:"has_recording"`
}

func (s *Store) InsertCallRecord(ctx context.Context, rec CallRecord) (CallRecord, error) {
	now := time.Now().Unix()
	if rec.StartedAt == 0 {
		rec.StartedAt = now
	}
	result, err := s.db.ExecContext(ctx, `
		INSERT INTO call_records (
			device_id, device_name, local_number, peer_number,
			direction, transport, status, started_at, ended_at,
			duration_seconds, recording_file, recording_bytes, created_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		rec.DeviceID, rec.DeviceName, rec.LocalNumber, rec.PeerNumber,
		rec.Direction, rec.Transport, rec.Status, rec.StartedAt, rec.EndedAt,
		rec.DurationSeconds, rec.RecordingFile, rec.RecordingBytes, now,
	)
	if err != nil {
		return CallRecord{}, err
	}
	id, err := result.LastInsertId()
	if err != nil {
		return CallRecord{}, err
	}
	rec.ID = id
	rec.HasRecording = rec.RecordingFile != "" && rec.RecordingBytes > 0
	return rec, nil
}

func (s *Store) UpdateCallRecordStatus(ctx context.Context, id int64, status string, peerNumber string) error {
	if peerNumber != "" {
		_, err := s.db.ExecContext(ctx, `
			UPDATE call_records
			SET status = ?, peer_number = CASE WHEN peer_number = '' THEN ? ELSE peer_number END
			WHERE id = ?`,
			status, peerNumber, id,
		)
		return err
	}
	_, err := s.db.ExecContext(ctx, `UPDATE call_records SET status = ? WHERE id = ?`, status, id)
	return err
}

func (s *Store) UpdateCallRecordFinish(
	ctx context.Context,
	id int64,
	status string,
	endedAt int64,
	durationSeconds int,
	recordingFile string,
	recordingBytes int64,
) error {
	if endedAt == 0 {
		endedAt = time.Now().Unix()
	}
	if recordingFile != "" {
		_, err := s.db.ExecContext(ctx, `
			UPDATE call_records
			SET status = ?, ended_at = ?, duration_seconds = CASE WHEN ? > duration_seconds THEN ? ELSE duration_seconds END,
			    recording_file = ?, recording_bytes = ?
			WHERE id = ?`,
			status, endedAt, durationSeconds, durationSeconds, recordingFile, recordingBytes, id,
		)
		return err
	}
	_, err := s.db.ExecContext(ctx, `
		UPDATE call_records
		SET status = ?, ended_at = ?, duration_seconds = CASE WHEN ? > duration_seconds THEN ? ELSE duration_seconds END
		WHERE id = ?`,
		status, endedAt, durationSeconds, durationSeconds, id,
	)
	return err
}

func (s *Store) ListCallRecords(ctx context.Context, deviceID string, limit int) ([]CallRecord, error) {
	if limit <= 0 || limit > 500 {
		limit = 100
	}
	var rows *sql.Rows
	var err error
	if deviceID != "" {
		rows, err = s.db.QueryContext(ctx, `
			SELECT id, device_id, device_name, local_number, peer_number,
			       direction, transport, status, started_at, ended_at,
			       duration_seconds, recording_file, recording_bytes
			FROM call_records
			WHERE device_id = ?
			ORDER BY started_at DESC, id DESC
			LIMIT ?`, deviceID, limit)
	} else {
		rows, err = s.db.QueryContext(ctx, `
			SELECT id, device_id, device_name, local_number, peer_number,
			       direction, transport, status, started_at, ended_at,
			       duration_seconds, recording_file, recording_bytes
			FROM call_records
			ORDER BY started_at DESC, id DESC
			LIMIT ?`, limit)
	}
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	records := make([]CallRecord, 0)
	for rows.Next() {
		var rec CallRecord
		if err := rows.Scan(
			&rec.ID, &rec.DeviceID, &rec.DeviceName, &rec.LocalNumber, &rec.PeerNumber,
			&rec.Direction, &rec.Transport, &rec.Status, &rec.StartedAt, &rec.EndedAt,
			&rec.DurationSeconds, &rec.RecordingFile, &rec.RecordingBytes,
		); err != nil {
			return nil, err
		}
		rec.HasRecording = rec.RecordingFile != "" && rec.RecordingBytes > 0
		records = append(records, rec)
	}
	return records, rows.Err()
}

func (s *Store) GetCallRecord(ctx context.Context, id int64) (CallRecord, error) {
	var rec CallRecord
	err := s.db.QueryRowContext(ctx, `
		SELECT id, device_id, device_name, local_number, peer_number,
		       direction, transport, status, started_at, ended_at,
		       duration_seconds, recording_file, recording_bytes
		FROM call_records
		WHERE id = ?`, id,
	).Scan(
		&rec.ID, &rec.DeviceID, &rec.DeviceName, &rec.LocalNumber, &rec.PeerNumber,
		&rec.Direction, &rec.Transport, &rec.Status, &rec.StartedAt, &rec.EndedAt,
		&rec.DurationSeconds, &rec.RecordingFile, &rec.RecordingBytes,
	)
	if errors.Is(err, sql.ErrNoRows) {
		return CallRecord{}, ErrNotFound
	}
	if err != nil {
		return CallRecord{}, err
	}
	rec.HasRecording = rec.RecordingFile != "" && rec.RecordingBytes > 0
	return rec, nil
}

func (s *Store) DeleteCallRecord(ctx context.Context, id int64) error {
	result, err := s.db.ExecContext(ctx, `DELETE FROM call_records WHERE id = ?`, id)
	if err != nil {
		return err
	}
	affected, err := result.RowsAffected()
	if err != nil {
		return err
	}
	if affected == 0 {
		return ErrNotFound
	}
	return nil
}
