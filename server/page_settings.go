package server

import (
	"context"
	"net/http"
	"strings"

	"github.com/jackc/pgx/v5"
)

type pageSettings struct {
	UserID     string `json:"userId"`
	InstanceID string `json:"instanceId"`
	Date       string `json:"date"`
	TimeZone   string `json:"timeZone"`
}

// The database supplies the local date, independent of the NAS timezone.
func readPageSettings(ctx context.Context, db DBTX, owner string) (pageSettings, error) {
	var settings pageSettings
	err := db.QueryRow(ctx, `SELECT id,`+instanceField+`,time_zone,
      to_char(statement_timestamp() AT TIME ZONE time_zone,'YYYY-MM-DD')
      FROM users WHERE id=$1`, owner).Scan(&settings.UserID, &settings.InstanceID, &settings.TimeZone, &settings.Date)
	return settings, err
}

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

func (a *App) pageSettings(w http.ResponseWriter, r *http.Request) error {
	ctx, owner := r.Context(), ownerID(r)
	if r.Method == http.MethodPut {
		var body struct {
			requestScope
			TimeZone string `json:"timeZone"`
		}
		if err := decode(r, &body); err != nil {
			return err
		}
		err := a.write(ctx, func(tx pgx.Tx) error {
			if err := lockTree(ctx, tx, owner); err != nil {
				return err
			}
			if err := body.verify(r, tx); err != nil {
				return err
			}
			if err := checkTimeZone(ctx, tx, body.TimeZone); err != nil {
				return err
			}
			_, err := tx.Exec(ctx, "UPDATE users SET time_zone=$2 WHERE id=$1", owner, body.TimeZone)
			return err
		})
		if err != nil {
			return err
		}
	}
	settings, err := readPageSettings(ctx, a.db, owner)
	if err != nil {
		return err
	}
	return respond(w, 200, settings)
}
