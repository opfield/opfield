package docker

import (
	"regexp"
	"strings"
	"testing"
)

// Every statement batch the daemon runs as the database owner resolves names
// in pg_catalog first, whatever objects the database's own schemas hold.
func TestPostgresPrincipalAndBindingSQLPinsTheSearchPath(t *testing.T) {
	batches := map[string]string{
		"reader": postgresQueryPrincipalApplySQL(postgresQueryPrincipalCommand{
			Username: "opfield_reader", Password: "secret", DatabaseName: "app", OwnerUsername: "app_owner",
		}),
		"writer": postgresQueryWriterApplySQL(postgresQueryWriterCommand{
			Username: "opfield_writer", Password: "secret", DatabaseName: "app", ApplicationPrincipalName: "app_role", OwnerUsername: "app_owner",
		}),
		"binding": postgresBindingCreateSQL(managedDatabaseBindingCommand{
			Username: "app_user", Password: "secret", DatabaseName: "app",
		}),
		"binding removal": postgresBindingRemoveSQL(managedDatabaseBindingCommand{
			Username: "app_user", DatabaseName: "app", OwnerUsername: "app_owner",
		}),
	}
	for name, sql := range batches {
		pin := strings.Index(sql, "SET search_path = pg_catalog, pg_temp;")
		if pin < 0 {
			t.Fatalf("%s: no pinned search_path:\n%s", name, sql)
		}
		if do := strings.Index(sql, "DO "); do >= 0 && do < pin {
			t.Fatalf("%s: a DO block runs before the search_path is pinned:\n%s", name, sql)
		}
	}
}

func TestPostgresQueryPrincipalSQLQualifiesCatalogCalls(t *testing.T) {
	unqualified := regexp.MustCompile(`(^|[^._a-z])(format|current_setting|pg_has_role)\(|(^|[^._a-z])(pg_roles|pg_namespace)\b`)
	for name, sql := range map[string]string{
		"reader": postgresQueryPrincipalApplySQL(postgresQueryPrincipalCommand{
			Username: "opfield_reader", Password: "secret", DatabaseName: "app", OwnerUsername: "app_owner",
		}),
		"writer": postgresQueryWriterApplySQL(postgresQueryWriterCommand{
			Username: "opfield_writer", Password: "secret", DatabaseName: "app", ApplicationPrincipalName: "app_role", OwnerUsername: "app_owner",
		}),
	} {
		if match := unqualified.FindString(sql); match != "" {
			t.Fatalf("%s: unqualified catalog name %q in:\n%s", name, match, sql)
		}
	}
}

// Binding roles keep what a binding grants applications, so existing apps that
// create their tables in public keep working.
func TestPostgresBindingSQLKeepsTheApplicationGrants(t *testing.T) {
	sql := postgresBindingCreateSQL(managedDatabaseBindingCommand{Username: "app_user", Password: "secret", DatabaseName: "app"})
	for _, grant := range []string{`GRANT ALL PRIVILEGES ON DATABASE "app" TO "app_user"`, `GRANT USAGE, CREATE ON SCHEMA public TO "app_user"`} {
		if !strings.Contains(sql, grant) {
			t.Fatalf("binding SQL lost %q:\n%s", grant, sql)
		}
	}
}
