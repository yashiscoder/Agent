using System.Data;
using System.Text;
using System.Text.RegularExpressions;
using Microsoft.Data.SqlClient;

namespace KD.DbReader;

/// <summary>
/// KD.DbReader: READ-ONLY access to the sandbox database (see README.md next to the solution).
///   dotnet run --project DB/KD.DbTools/KD.DbReader -- &lt;command&gt; [args] [--options]
/// Every command opens the connection like KDBE (Microsoft.Data.SqlClient, ConnectionStrings:DbConnection), with
/// ApplicationIntent=ReadOnly, runs inside a transaction that is ALWAYS rolled back, and never prints the password.
/// </summary>
public static class Program
{
    const string Usage = """
        KD.DbReader: read-only access to the sandbox database (connection like KDBE: ConnectionStrings:DbConnection).

        Usage: dotnet run --project DB/KD.DbTools/KD.DbReader -- <command> [args] [options]

          test                          Connect and show server, database, login and SQL Server version
          export [--types sp,view,fn,trigger] [--like <pattern>] [--out <dir>]
                                        Save object definitions as .sql files (default: SPs into DB/StoredProcedures;
                                        views → DB/Views, functions → DB/Functions, triggers → DB/Triggers)
          sp <name>                     Print the definition of one SP / view / function / trigger
          params <sp>                   Parameters of an SP or function
          find <text> [--types ...]     SPs / views / functions / triggers whose code contains <text>, with line numbers
          tables [--like <pattern>]     Tables with their approximate row counts (metadata only, no data)
          columns <table>               Columns of a table or view: type, null, PK, FK, default
          deps <name>                   What an object uses, and which objects use it
          query "<SELECT …>" [--max N] [--no-mask] [--secret-out .kd-stack/<file>.json]
                                        One read-only SELECT (max 100 rows by default, 5000 at most); emails and
                                        phone numbers are masked unless --no-mask. With --secret-out the rows go,
                                        unmasked, to a JSON file under <workspace>/.kd-stack/ (git-ignored) and only
                                        the column names and row count are printed (e.g. a test login for Playwright)
          check-sql <file.sql>          Compile-check a change script WITHOUT running it (SET NOEXEC ON + rollback)

        Options: --workspace <dir> (default: found from the current folder), --schema <name> (filter), --timeout <s>

        Connection: environment variable ConnectionStrings__DbConnection (set by AGENTOVIX), else
        <workspace>/config/local-db.json. KDBE's appsettings.json is never read. Live databases are refused.
        """;

    static readonly Dictionary<string, (string Type, string Folder, string Label)> Kinds = new()
    {
        ["sp"] = ("P", "StoredProcedures", "stored procedure"),
        ["view"] = ("V", "Views", "view"),
        ["fn"] = ("FN,IF,TF", "Functions", "function"),
        ["trigger"] = ("TR", "Triggers", "trigger"),
    };

    public static async Task<int> Main(string[] argv)
    {
        Console.OutputEncoding = Encoding.UTF8;
        var (args, opts) = Parse(argv);
        if (args.Count == 0 || args[0] is "help" or "-h" or "--help") { Console.WriteLine(Usage); return args.Count == 0 ? 1 : 0; }
        try
        {
            var workspace = DbConfig.FindWorkspace(opts.GetValueOrDefault("workspace"));
            var cmd = args[0].ToLowerInvariant();
            var rest = args.Skip(1).ToList();
            // Checks that need no database first (so a bad query never opens a connection).
            if (cmd == "query") ReadOnlyGuard.CheckQuery(Arg(rest, "a SELECT query"));
            string? script = null;
            if (cmd == "check-sql")
            {
                var file = Path.GetFullPath(Arg(rest, "a .sql file"), workspace);
                if (!File.Exists(file)) throw new DbToolException($"File not found: {file}");
                script = File.ReadAllText(file);
                ReadOnlyGuard.CheckCompileOnly(script);
            }
            var cfg = DbConfig.Load(workspace);
            int timeout = int.TryParse(opts.GetValueOrDefault("timeout"), out var t) && t is > 0 and <= 600 ? t : 60;
            await using var conn = new SqlConnection(cfg.ConnectionString);
            try { await conn.OpenAsync(); }
            catch (SqlException e) { throw new DbToolException($"Cannot connect to {cfg.Server} / {cfg.Database} ({e.Message.Split('\n')[0]})"); }
            await using var tx = (SqlTransaction)await conn.BeginTransactionAsync(IsolationLevel.ReadCommitted);
            var db = new Db(conn, tx, timeout);
            try
            {
                return cmd switch
                {
                    "test" => await Test(db, cfg),
                    "export" => await Export(db, cfg, workspace, opts),
                    "sp" or "def" or "helptext" => await Definition(db, Arg(rest, "an object name")),
                    "params" => await Params(db, Arg(rest, "an SP name")),
                    "find" => await Find(db, Arg(rest, "the text to find"), opts),
                    "tables" => await Tables(db, opts),
                    "columns" => await Columns(db, Arg(rest, "a table name")),
                    "deps" => await Deps(db, Arg(rest, "an object name")),
                    "query" => await Query(db, rest[0], opts, workspace),
                    "check-sql" => await CheckSql(db, script!),
                    _ => throw new DbToolException($"Unknown command \"{cmd}\". Run with --help."),
                };
            }
            finally
            {
                // Read-only by construction: whatever happened, nothing is ever committed.
                try { await tx.RollbackAsync(); } catch { /* the connection already rolled it back */ }
            }
        }
        catch (DbToolException e) { Console.Error.WriteLine($"ERROR: {e.Message}"); return 2; }
        catch (SqlException e) { Console.Error.WriteLine($"SQL ERROR {e.Number}: {e.Message}"); return 3; }
    }

    // ---------- commands ----------
    static async Task<int> Test(Db db, DbConfig cfg)
    {
        var r = await db.Rows("SELECT @@SERVERNAME, DB_NAME(), SUSER_SNAME(), CAST(SERVERPROPERTY('ProductVersion') AS nvarchar(50)), CAST(SERVERPROPERTY('Edition') AS nvarchar(100)), " +
            "(SELECT COUNT(*) FROM sys.procedures), (SELECT COUNT(*) FROM sys.tables), (SELECT COUNT(*) FROM sys.views)");
        var x = r[0];
        Console.WriteLine($"Connected (read-only) via {cfg.Source}");
        Console.WriteLine($"Server: {cfg.Server} ({x[0]})  Database: {x[1]}  Login: {x[2]}");
        Console.WriteLine($"SQL Server {x[3]} {x[4]}");
        Console.WriteLine($"Objects: {x[5]} stored procedures, {x[6]} tables, {x[7]} views");
        return 0;
    }

    static async Task<int> Export(Db db, DbConfig cfg, string workspace, Dictionary<string, string> opts)
    {
        var kinds = (opts.GetValueOrDefault("types") ?? "sp").Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries).Select(k => k.ToLowerInvariant()).ToList();
        foreach (var k in kinds) if (!Kinds.ContainsKey(k)) throw new DbToolException($"Unknown type \"{k}\" (use sp, view, fn, trigger)");
        var like = opts.GetValueOrDefault("like");
        var schema = opts.GetValueOrDefault("schema");
        int total = 0;
        foreach (var k in kinds)
        {
            var (types, folder, label) = Kinds[k];
            var outDir = opts.TryGetValue("out", out var o) ? Path.GetFullPath(kinds.Count > 1 ? Path.Combine(o, folder) : o, workspace) : Path.Combine(workspace, "DB", folder);
            Directory.CreateDirectory(outDir);
            var rows = await db.Rows($"""
                SELECT s.name, o.name, o.type, m.definition, o.modify_date
                FROM sys.objects o JOIN sys.schemas s ON s.schema_id = o.schema_id
                LEFT JOIN sys.sql_modules m ON m.object_id = o.object_id
                WHERE o.type IN ({string.Join(",", types.Split(',').Select(x => $"'{x}'"))}) AND o.is_ms_shipped = 0
                  AND (@like IS NULL OR o.name LIKE @like) AND (@schema IS NULL OR s.name = @schema)
                ORDER BY s.name, o.name
                """, ("@like", like), ("@schema", schema));
            int written = 0, unchanged = 0, encrypted = 0;
            var names = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            foreach (var r in rows)
            {
                var name = $"{r[0]}.{r[1]}";
                var file = Path.Combine(outDir, SafeFileName(name) + ".sql");
                names.Add(Path.GetFileName(file));
                var def = r[3] as string;
                if (def is null) encrypted++;
                var text = new StringBuilder()
                    .AppendLine($"-- {label}: [{r[0]}].[{r[1]}]")
                    .AppendLine($"-- Exported read-only from {cfg.Database} by KD.DbReader. Last modified in the database: {(DateTime)r[4]:yyyy-MM-dd HH:mm}")
                    .AppendLine("-- Reference copy of the database version. Changes go in DB/Changes/<TICKET>/ (see DB/README.md).")
                    .AppendLine(def is null ? "-- The definition is encrypted (WITH ENCRYPTION) and cannot be read." : def.Trim())
                    .AppendLine("GO").ToString().Replace("\r\n", "\n").Replace("\n", "\r\n");
                if (File.Exists(file) && SameIgnoringHeader(File.ReadAllText(file), text)) { unchanged++; continue; }
                await File.WriteAllTextAsync(file, text, new UTF8Encoding(false));
                written++;
            }
            var stale = like is null && schema is null
                ? Directory.GetFiles(outDir, "*.sql").Select(Path.GetFileName).Where(f => !names.Contains(f!)).ToList() : [];
            Console.WriteLine($"{folder}: {rows.Count} {label}(s) → {Rel(workspace, outDir)}  ({written} written, {unchanged} unchanged{(encrypted > 0 ? $", {encrypted} encrypted" : "")})");
            if (stale.Count > 0) Console.WriteLine($"  {stale.Count} file(s) there no longer exist in the database (left in place): {string.Join(", ", stale.Take(10))}{(stale.Count > 10 ? " …" : "")}");
            total += rows.Count;
        }
        return total > 0 ? 0 : 1;
    }

    static async Task<int> Definition(Db db, string name)
    {
        var r = await db.Rows("SELECT OBJECT_DEFINITION(OBJECT_ID(@n)), OBJECT_ID(@n)", ("@n", name));
        if (r[0][1] is DBNull) throw new DbToolException($"No object named {name} (try: find {name.Split('.').Last()})");
        if (r[0][0] is DBNull) throw new DbToolException($"{name} has no readable definition (a table, or encrypted)");
        Console.WriteLine(((string)r[0][0]).Trim());
        return 0;
    }

    static async Task<int> Params(Db db, string name)
    {
        var rows = await db.Rows("""
            SELECT p.name, TYPE_NAME(p.user_type_id), p.max_length, p.precision, p.scale, p.is_output, p.has_default_value
            FROM sys.parameters p WHERE p.object_id = OBJECT_ID(@n) ORDER BY p.parameter_id
            """, ("@n", name));
        if (rows.Count == 0) { Console.WriteLine($"{name}: no parameters (or no such object)"); return 0; }
        foreach (var r in rows) Console.WriteLine($"{(r[0] as string is { Length: > 0 } n ? n : "(return)")} {TypeText((string)r[1], (short)r[2], (byte)r[3], (byte)r[4])}{((bool)r[5] ? " OUTPUT" : "")}{((bool)r[6] ? " = default" : "")}");
        return 0;
    }

    static async Task<int> Find(Db db, string text, Dictionary<string, string> opts)
    {
        var kinds = (opts.GetValueOrDefault("types") ?? "sp,view,fn,trigger").Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);
        var types = kinds.SelectMany(k => Kinds.TryGetValue(k.ToLowerInvariant(), out var v) ? v.Type.Split(',') : throw new DbToolException($"Unknown type \"{k}\"")).ToList();
        var rows = await db.Rows($"""
            SELECT s.name + '.' + o.name, o.type_desc, m.definition
            FROM sys.sql_modules m JOIN sys.objects o ON o.object_id = m.object_id JOIN sys.schemas s ON s.schema_id = o.schema_id
            WHERE o.type IN ({string.Join(",", types.Select(x => $"'{x}'"))}) AND m.definition LIKE @t ESCAPE '\'
            ORDER BY o.type, s.name, o.name
            """, ("@t", "%" + text.Replace(@"\", @"\\").Replace("%", @"\%").Replace("_", @"\_").Replace("[", @"\[") + "%"));
        foreach (var r in rows)
        {
            var lines = ((string)r[2]).Split('\n');
            var hits = lines.Select((l, i) => (l, i)).Where(x => x.l.Contains(text, StringComparison.OrdinalIgnoreCase)).Take(5).ToList();
            Console.WriteLine($"{r[0]}  ({((string)r[1]).ToLowerInvariant().Replace('_', ' ')})");
            foreach (var (l, i) in hits) Console.WriteLine($"  {i + 1}: {Shorten(l.Trim(), 160)}");
        }
        Console.WriteLine($"{rows.Count} object(s) contain \"{text}\"");
        return 0;
    }

    static async Task<int> Tables(Db db, Dictionary<string, string> opts)
    {
        var rows = await db.Rows("""
            SELECT s.name + '.' + t.name, SUM(CASE WHEN p.index_id IN (0, 1) THEN p.rows ELSE 0 END)
            FROM sys.tables t JOIN sys.schemas s ON s.schema_id = t.schema_id LEFT JOIN sys.partitions p ON p.object_id = t.object_id
            WHERE (@like IS NULL OR t.name LIKE @like) AND (@schema IS NULL OR s.name = @schema)
            GROUP BY s.name, t.name ORDER BY s.name, t.name
            """, ("@like", opts.GetValueOrDefault("like")), ("@schema", opts.GetValueOrDefault("schema")));
        foreach (var r in rows) Console.WriteLine($"{r[0]}  ~{r[1]} rows");
        Console.WriteLine($"{rows.Count} table(s)");
        return 0;
    }

    static async Task<int> Columns(Db db, string name)
    {
        var rows = await db.Rows("""
            SELECT c.name, TYPE_NAME(c.user_type_id), c.max_length, c.precision, c.scale, c.is_nullable, c.is_identity,
              CASE WHEN EXISTS (SELECT 1 FROM sys.index_columns ic JOIN sys.indexes i ON i.object_id = ic.object_id AND i.index_id = ic.index_id
                                WHERE i.is_primary_key = 1 AND ic.object_id = c.object_id AND ic.column_id = c.column_id) THEN 1 ELSE 0 END,
              (SELECT TOP 1 OBJECT_SCHEMA_NAME(fk.referenced_object_id) + '.' + OBJECT_NAME(fk.referenced_object_id) + '.' + COL_NAME(fk.referenced_object_id, fk.referenced_column_id)
               FROM sys.foreign_key_columns fk WHERE fk.parent_object_id = c.object_id AND fk.parent_column_id = c.column_id),
              OBJECT_DEFINITION(c.default_object_id)
            FROM sys.columns c WHERE c.object_id = OBJECT_ID(@n) ORDER BY c.column_id
            """, ("@n", name));
        if (rows.Count == 0) throw new DbToolException($"No table or view named {name} (try: tables --like %{name.Split('.').Last()}%)");
        foreach (var r in rows)
            Console.WriteLine($"{r[0]} {TypeText((string)r[1], (short)r[2], (byte)r[3], (byte)r[4])}{((bool)r[5] ? " NULL" : " NOT NULL")}{((bool)r[6] ? " IDENTITY" : "")}{((int)r[7] == 1 ? " PK" : "")}{(r[8] is string fk ? $" FK>{fk}" : "")}{(r[9] is string d ? $" DEFAULT {d}" : "")}");
        return 0;
    }

    static async Task<int> Deps(Db db, string name)
    {
        var uses = await db.Rows("""
            SELECT DISTINCT COALESCE(d.referenced_schema_name + '.', '') + d.referenced_entity_name, COALESCE(o.type_desc, '?')
            FROM sys.sql_expression_dependencies d LEFT JOIN sys.objects o ON o.object_id = d.referenced_id
            WHERE d.referencing_id = OBJECT_ID(@n) ORDER BY 1
            """, ("@n", name));
        var usedBy = await db.Rows("""
            SELECT DISTINCT OBJECT_SCHEMA_NAME(d.referencing_id) + '.' + OBJECT_NAME(d.referencing_id), o.type_desc
            FROM sys.sql_expression_dependencies d JOIN sys.objects o ON o.object_id = d.referencing_id
            WHERE d.referenced_id = OBJECT_ID(@n) ORDER BY 1
            """, ("@n", name));
        Console.WriteLine($"{name} uses ({uses.Count}):");
        foreach (var r in uses) Console.WriteLine($"  {r[0]}  ({((string)r[1]).ToLowerInvariant().Replace('_', ' ')})");
        Console.WriteLine($"{name} is used by ({usedBy.Count}):");
        foreach (var r in usedBy) Console.WriteLine($"  {r[0]}  ({((string)r[1]).ToLowerInvariant().Replace('_', ' ')})");
        Console.WriteLine("(database objects only: search KDBE for callers in C#, e.g. grep -rn \"<SP name>\" KDBE --include=*.cs)");
        return 0;
    }

    static readonly Regex Email = new(@"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}");
    static readonly Regex Phone = new(@"(?<!\d)(?:\+?91[- ]?)?[6-9]\d{9}(?!\d)");
    static readonly Regex Aadhaar = new(@"(?<!\d)\d{4}[ -]?\d{4}[ -]?\d{4}(?!\d)");

    static async Task<int> Query(Db db, string sql, Dictionary<string, string> opts, string workspace)
    {
        int max = int.TryParse(opts.GetValueOrDefault("max"), out var m) ? Math.Clamp(m, 1, 5000) : 100;
        bool mask = !opts.ContainsKey("no-mask");
        string? secretOut = null;
        if (opts.TryGetValue("secret-out", out var so))
        {
            // Only inside <workspace>/.kd-stack/ (git-ignored), so secrets never land in tickets/, reports or commits.
            var dir = Path.GetFullPath(Path.Combine(workspace, ".kd-stack")) + Path.DirectorySeparatorChar;
            secretOut = Path.GetFullPath(string.IsNullOrWhiteSpace(so) ? "x" : so, workspace);
            if (!secretOut.StartsWith(dir, StringComparison.OrdinalIgnoreCase) || !secretOut.EndsWith(".json", StringComparison.OrdinalIgnoreCase))
                throw new DbToolException("--secret-out must be a .json file inside .kd-stack/ (e.g. --secret-out .kd-stack/test-login.json)");
            max = Math.Min(max, 20);
        }
        await using var cmd = db.Command(sql);
        await using var rd = await cmd.ExecuteReaderAsync(CommandBehavior.SingleResult);
        var cols = Enumerable.Range(0, rd.FieldCount).Select(rd.GetName).ToList();
        if (secretOut is not null)
        {
            var rows = new List<Dictionary<string, object?>>();
            while (rows.Count < max && await rd.ReadAsync())
            {
                var row = new Dictionary<string, object?>();
                for (int i = 0; i < rd.FieldCount; i++)
                    row[cols[i]] = rd.IsDBNull(i) ? null : rd.GetValue(i) switch { DateTime d => d.ToString("yyyy-MM-dd HH:mm:ss"), byte[] b => $"<{b.Length} bytes>", var o => Convert.ToString(o, System.Globalization.CultureInfo.InvariantCulture) };
                rows.Add(row);
            }
            Directory.CreateDirectory(Path.GetDirectoryName(secretOut)!);
            File.WriteAllText(secretOut, System.Text.Json.JsonSerializer.Serialize(rows, new System.Text.Json.JsonSerializerOptions { WriteIndented = true }));
            Console.WriteLine($"Columns: {string.Join(", ", cols)}");
            Console.WriteLine($"({rows.Count} row(s) written to {Rel(workspace, secretOut)}; values are not shown. Read them only from code, e.g. the Playwright spec)");
            return 0;
        }
        Console.WriteLine(string.Join("\t", cols));
        int n = 0; bool more = false;
        while (await rd.ReadAsync())
        {
            if (n == max) { more = true; break; }
            var vals = new string[rd.FieldCount];
            for (int i = 0; i < rd.FieldCount; i++)
            {
                var v = rd.IsDBNull(i) ? "NULL" : rd.GetValue(i) switch { DateTime d => d.ToString("yyyy-MM-dd HH:mm:ss"), byte[] b => $"<{b.Length} bytes>", var o => Convert.ToString(o, System.Globalization.CultureInfo.InvariantCulture) ?? "" };
                v = v.Replace("\t", " ").Replace("\r", " ").Replace("\n", " ");
                if (mask) v = Aadhaar.Replace(Phone.Replace(Email.Replace(v, "[EMAIL]"), "[PHONE]"), "[ID]");
                vals[i] = Shorten(v, 300);
            }
            Console.WriteLine(string.Join("\t", vals));
            n++;
        }
        Console.WriteLine($"({n} row(s){(more ? $", more not shown: raise --max (up to 5000) or narrow the WHERE" : "")}{(mask ? "; emails / phone / Aadhaar-like numbers masked" : "")})");
        return 0;
    }

    static async Task<int> CheckSql(Db db, string script)
    {
        var batches = ReadOnlyGuard.SplitBatches(script);
        await db.Exec("SET NOEXEC ON");
        int i = 0, failed = 0;
        foreach (var b in batches)
        {
            i++;
            try { await db.Exec(b); }
            catch (SqlException e)
            {
                failed++;
                foreach (SqlError err in e.Errors) Console.WriteLine($"Batch {i}, line {err.LineNumber}: error {err.Number}: {err.Message}");
            }
        }
        await db.Exec("SET NOEXEC OFF");
        Console.WriteLine(failed == 0
            ? $"OK: {batches.Count} batch(es) compiled, nothing was executed or changed. (Missing tables are only reported when the SP runs: SQL Server resolves them late.)"
            : $"{failed} of {batches.Count} batch(es) failed to compile. Nothing was executed or changed.");
        return failed == 0 ? 0 : 4;
    }

    // ---------- helpers ----------
    sealed class Db(SqlConnection conn, SqlTransaction tx, int timeout)
    {
        public SqlCommand Command(string sql, params (string Name, object? Value)[] ps)
        {
            var c = new SqlCommand(sql, conn, tx) { CommandTimeout = timeout };
            foreach (var (n, v) in ps) c.Parameters.AddWithValue(n, v ?? DBNull.Value);
            return c;
        }
        public async Task<List<object[]>> Rows(string sql, params (string Name, object? Value)[] ps)
        {
            await using var c = Command(sql, ps);
            await using var r = await c.ExecuteReaderAsync();
            var list = new List<object[]>();
            while (await r.ReadAsync()) { var row = new object[r.FieldCount]; r.GetValues(row); list.Add(row); }
            return list;
        }
        public async Task Exec(string sql) { await using var c = Command(sql); await c.ExecuteNonQueryAsync(); }
    }

    static (List<string>, Dictionary<string, string>) Parse(string[] argv)
    {
        var args = new List<string>();
        var opts = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        for (int i = 0; i < argv.Length; i++)
        {
            if (argv[i].StartsWith("--") && argv[i].Length > 2)
            {
                var k = argv[i][2..];
                var eq = k.IndexOf('=');
                if (eq > 0) opts[k[..eq]] = k[(eq + 1)..];
                else if (k is "no-mask") opts[k] = "1";
                else if (i + 1 < argv.Length) opts[k] = argv[++i];
                else opts[k] = "";
            }
            else args.Add(argv[i]);
        }
        return (args, opts);
    }

    static string Arg(List<string> rest, string what) => rest.Count > 0 && rest[0].Trim() != "" ? rest[0].Trim() : throw new DbToolException($"Give {what}");
    static string Shorten(string s, int n) => s.Length <= n ? s : s[..n] + "…";
    static string Rel(string root, string p) => Path.GetRelativePath(root, p).Replace('\\', '/');
    static string SafeFileName(string s) => Regex.Replace(s, @"[^\w.\-]", "_");
    static bool SameIgnoringHeader(string a, string b)
    {
        static string Body(string s) => string.Join("\n", s.Replace("\r\n", "\n").Split('\n').Where(l => !l.StartsWith("-- Exported read-only from")));
        return Body(a) == Body(b);
    }
    static string TypeText(string type, short len, byte prec, byte scale) => type switch
    {
        "varchar" or "char" or "varbinary" or "binary" => $"{type}({(len == -1 ? "max" : len.ToString())})",
        "nvarchar" or "nchar" => $"{type}({(len == -1 ? "max" : (len / 2).ToString())})",
        "decimal" or "numeric" => $"{type}({prec},{scale})",
        _ => type,
    };
}
