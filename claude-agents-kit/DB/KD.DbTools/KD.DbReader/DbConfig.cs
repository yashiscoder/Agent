using System.Text.Json;
using System.Text.RegularExpressions;
using Microsoft.Data.SqlClient;

namespace KD.DbReader;

/// <summary>
/// Finds the connection string the same way KDBE does (the "ConnectionStrings:DbConnection" setting), but ONLY from the
/// sandbox sources, never from KDBE's appsettings.json (which may point at the Live database):
///   1. environment variable ConnectionStrings__DbConnection (AGENTOVIX sets it from config/local-db.json for every agent)
///   2. &lt;workspace&gt;/config/local-db.json  ("connectionString", or "server" + "database" + "user" + "password")
/// A Live database or a denied server is refused before any connection is opened.
/// </summary>
public sealed class DbConfig
{
    public required string ConnectionString { get; init; }
    public required string Server { get; init; }
    public required string Database { get; init; }
    public required string Source { get; init; }

    static readonly Regex LiveDb = new(@"_live\b|^live$", RegexOptions.IgnoreCase);
    // The production server. More via "denyServers" in config/local-db.json. (172.18.177.221 is the team's own
    // non-production copy: allowed, with "Not production" ticked for its Kaushal_Darpan_Live name.)
    static readonly string[] DefaultDenyServers = ["192.168.10.23"];

    /// <param name="forChanges">KD.DbApply: a normal (read-write) connection, allowed only to the project's approved
    /// database (KD_DB_APPROVED, set by AGENTOVIX). KD.DbReader always connects with read-only intent.</param>
    public static DbConfig Load(string workspace, bool forChanges = false)
    {
        string? conn = null, source = null;
        var deny = new List<string>(DefaultDenyServers);
        var file = Path.Combine(workspace, "config", "local-db.json");
        JsonElement? json = null;
        if (File.Exists(file))
        {
            try { json = JsonDocument.Parse(File.ReadAllText(file)).RootElement; }
            catch (JsonException e) { throw new DbToolException($"config/local-db.json is not valid JSON ({e.Message})"); }
            if (json.Value.TryGetProperty("denyServers", out var ds) && ds.ValueKind == JsonValueKind.Array)
                deny.AddRange(ds.EnumerateArray().Select(x => x.GetString() ?? "").Where(x => x != ""));
        }

        var env = Environment.GetEnvironmentVariable("ConnectionStrings__DbConnection");
        if (!string.IsNullOrWhiteSpace(env)) { conn = env; source = "environment variable ConnectionStrings__DbConnection"; }
        else if (json is { } j)
        {
            string Str(string name) => j.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() ?? "" : "";
            var cs = Str("connectionString");
            if (cs != "" && !cs.Contains("<password>", StringComparison.OrdinalIgnoreCase)) conn = cs;
            else if (Str("server") != "" && Str("database") != "")
            {
                var b = new SqlConnectionStringBuilder { DataSource = Str("server"), InitialCatalog = Str("database"), TrustServerCertificate = true };
                if (Str("user") != "") { b.UserID = Str("user"); b.Password = Str("password"); } else b.IntegratedSecurity = true;
                conn = b.ConnectionString;
            }
            source = "config/local-db.json";
        }
        if (conn is null)
            throw new DbToolException($"No sandbox database configured. Create {file} from claude-agents-kit/config/local-db.example.json " +
                "(server, database, user, password) or set ConnectionStrings__DbConnection. KDBE's appsettings.json is never used: it may point at Live.");

        SqlConnectionStringBuilder sb;
        try { sb = new SqlConnectionStringBuilder(conn); }
        catch (Exception e) { throw new DbToolException($"The connection string from {source} is invalid ({e.Message})"); }
        var server = sb.DataSource.Trim();
        var db = sb.InitialCatalog.Trim();
        if (server == "" || db == "") throw new DbToolException($"The connection string from {source} needs a server and a database");
        // A name with "Live" is refused unless the project marked the database as its own non-production copy
        // (AGENTOVIX sets KD_DB_ALLOW_LIVE_NAME=1; a plain session reads "allowLiveName": true in config/local-db.json).
        // That lifts the NAME check only: the denied production servers below are always refused.
        var allowLiveName = Environment.GetEnvironmentVariable("KD_DB_ALLOW_LIVE_NAME") == "1"
            || (json is { } jl && jl.TryGetProperty("allowLiveName", out var al) && al.ValueKind == JsonValueKind.True);
        if (LiveDb.IsMatch(db) && !allowLiveName)
            throw new DbToolException($"Refused: \"{db}\" is a Live database. Only the sandbox may be used (for your own non-production copy, tick \"Not production\" in Edit project, or set \"allowLiveName\": true).");
        var host = server.Split(',', '\\')[0].Trim().Replace("tcp:", "", StringComparison.OrdinalIgnoreCase);
        if (deny.Any(d => string.Equals(d.Trim(), host, StringComparison.OrdinalIgnoreCase)))
            throw new DbToolException($"Refused: the server {host} is not allowed (production).");

        if (forChanges)
        {
            // Changes only on the database the project approved (AGENTOVIX: Edit project → Database).
            var approved = Environment.GetEnvironmentVariable("KD_DB_APPROVED");
            if (string.IsNullOrWhiteSpace(approved))
                throw new DbToolException("Refused: KD_DB_APPROVED is not set. Database changes run only from AGENTOVIX, on the project's approved database.");
            if (!string.Equals(approved.Trim(), $"{server} / {db}", StringComparison.OrdinalIgnoreCase))
                throw new DbToolException($"Refused: the connection points at {server} / {db}, but the project's approved database is {approved.Trim()}.");
            sb.ApplicationName = "KD.DbApply (additive changes)";
        }
        else
        {
            // Read-only intent, a clear name in the server's session list, and no pooled state shared with other tools.
            sb.ApplicationIntent = ApplicationIntent.ReadOnly;
            sb.ApplicationName = "KD.DbReader (read-only)";
        }
        if (sb.ConnectTimeout < 5 || sb.ConnectTimeout > 60) sb.ConnectTimeout = 20;
        sb.MultipleActiveResultSets = false;
        return new DbConfig { ConnectionString = sb.ConnectionString, Server = server, Database = db, Source = source! };
    }

    /// <summary>The workspace root: --workspace, else the nearest folder (from the current one up) with config/local-db.json, or with DB + KDBE.</summary>
    public static string FindWorkspace(string? given)
    {
        if (!string.IsNullOrWhiteSpace(given)) return Path.GetFullPath(given);
        foreach (var start in new[] { Directory.GetCurrentDirectory(), AppContext.BaseDirectory })
        {
            for (var d = new DirectoryInfo(start); d != null; d = d.Parent)
            {
                if (File.Exists(Path.Combine(d.FullName, "config", "local-db.json"))) return d.FullName;
                if (Directory.Exists(Path.Combine(d.FullName, "DB")) && Directory.Exists(Path.Combine(d.FullName, "KDBE"))) return d.FullName;
            }
        }
        return Directory.GetCurrentDirectory();
    }
}

public sealed class DbToolException(string message) : Exception(message);
