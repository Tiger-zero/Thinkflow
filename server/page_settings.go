package server

import (
	"context"
	"net/http"
	"strings"

	"github.com/jackc/pgx/v5"
)

type localDay struct {
	Date     string `json:"date"`
	TimeZone string `json:"timeZone"`
}

type pageSettings struct {
	UserID     string `json:"userId"`
	InstanceID string `json:"instanceId"`
	localDay
}

// The database supplies both zone validation and local dates. This keeps NAS
// containers independent of the host timezone and Go runtime timezone files.
func checkTimeZone(ctx context.Context, db DBTX, zone string) error {
	var valid bool
	if len(zone) > 0 && len(zone) <= 100 && !strings.ContainsRune(zone, 0) {
		if err := db.QueryRow(ctx, "SELECT EXISTS (SELECT 1 FROM pg_timezone_names WHERE name=$1)", zone).Scan(&valid); err != nil {
			return err
		}
	}
	if !valid {
		return fail(400, "请选择有效的时区")
	}
	return nil
}

func readPageSettings(ctx context.Context, db DBTX, owner string) (pageSettings, error) {
	var settings pageSettings
	err := db.QueryRow(ctx, `SELECT id,`+instanceField+`,time_zone,
      to_char(statement_timestamp() AT TIME ZONE time_zone,'YYYY-MM-DD')
      FROM users WHERE id=$1`, owner).Scan(&settings.UserID, &settings.InstanceID, &settings.TimeZone, &settings.Date)
	return settings, err
}

func (a *App) getPageSettings(w http.ResponseWriter, r *http.Request) error {
	settings, err := readPageSettings(r.Context(), a.db, actorID(r))
	if err != nil {
		return err
	}
	return respond(w, 200, settings)
}

func (a *App) setTimeZone(w http.ResponseWriter, r *http.Request) error {
	var body struct {
		requestScope
		TimeZone string `json:"timeZone"`
	}
	if err := decode(r, &body); err != nil {
		return err
	}
	ctx, owner := r.Context(), actorID(r)
	var settings pageSettings
	err := a.write(ctx, func(tx pgx.Tx) error {
		if err := body.verify(ctx, tx, owner); err != nil {
			return err
		}
		if err := checkTimeZone(ctx, tx, body.TimeZone); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, "UPDATE users SET time_zone=$2 WHERE id=$1", owner, body.TimeZone); err != nil {
			return err
		}
		var err error
		settings, err = readPageSettings(ctx, tx, owner)
		return err
	})
	if err != nil {
		return err
	}
	return respond(w, 200, settings)
}
