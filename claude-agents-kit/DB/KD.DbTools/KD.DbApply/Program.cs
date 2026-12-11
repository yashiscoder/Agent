using System.Data;
using System.Text;
using Microsoft.Data.SqlClient;
using KD.DbReader;

namespace KD.DbApply;

/// <summary>
/// KD.DbApply: ADDITIVE database changes for a ticket, on the project's approved database only (see ChangeGuard).
/// Existing objects and existing data are never touched: changed SPs and tables are NEW copies named
/// &lt;name&gt;_&lt;yyyyMMddHHmm&gt;_Grievance&lt;ticket&gt;, and the fix branch of KDBE uses those names.
/// </summary>
public static class Program
{
    const string Usage = """
        KD.DbApply: additive database changes for one ticket (existing objects and data are never touched).

        Usage: dotnet run --project DB/KD.DbTools/KD.DbApply -- <command> [args] --ticket <ID>

          name <object> [<object> …]   The new name(s) to use now: <object>_<yyyyMMddHHmm>_Grievance<ticket>
          check <DB/Changes/<ID>/file.sql>
                                       Run the guard, then the whole script inside a transaction that is ALWAYS rolled
                                       back (nothing stays in the database)
          apply <DB/Changes/<ID>/file.sql>
                                       Same checks, then run it for real in one transaction (all or nothing) and write
                                       DB/Changes/<ID>/<ID>_ROLLBACK_<time>.sql (drops what was created) and applied.md

        Allowed: CREATE [OR ALTER] PROCEDURE / FUNCTION / VIEW / TABLE and indexes, only for NEW names ending in
        _<yyyyMMddHHmm>_Grievance<ticket>; SELECT * INTO <Table>_…_Grievance… FROM <Table> (a copy with its data);
        INSERT / UPDATE / DELETE / ALTER only on those copies (or #temp / @table). EXEC only of such new SPs.
        Refused: anything that changes an existing object or row, triggers, dynamic SQL, USE, permissions.
        Connection: ConnectionStrings__DbConnection, only when it is the project's approved database (KD_DB_APPROVED).
        """;

    public static async Task<int> Main(string[] argv)
    {
        Console.OutputEncoding = Encoding.UTF8;
        var (args, opts) = Parse(argv);
        if (args.Count == 0 || args[0] is "help" or "-h" or "--help") { Console.WriteLine(Usage); return args.Count == 0 ? 1 : 0; }
        try
        {
            var guard = new ChangeGuard(opts.GetValueOrDefault("ticket") ?? "");
            var cmd = args[0].ToLowerInvariant();
            var rest = args.Skip(1).ToList();
            if (cmd == "name")
            {
                if (rest.Count == 0) throw new DbToolException("Give the object name(s), e.g. name USP_M_PostServiceType_Insert M_PostServiceType");
                var now = DateTime.Now;
                foreach (var o in rest) Console.WriteLine($"{o} → {guard.NewName(o, now)}");
                return 0;
            }
            if (cmd is not ("check" or "apply")) throw new DbToolException($"Unknown command \"{cmd}\". Run with --help.");

            var workspace = DbConfig.FindWorkspace(opts.GetValueOrDefault("workspace"));
            if (rest.Count == 0) throw new DbToolException("Give the change script: DB/Changes/<ID>/<file>.sql");
            var file = Path.GetFullPath(rest[0], workspace);
            var changesDir = Path.GetFullPath(Path.Combine(workspace, "DB", "Changes", guard.Ticket)) + Path.DirectorySeparatorChar;
            if (!file.StartsWith(changesDir, StringComparison.OrdinalIgnoreCase) || !file.EndsWith(".sql", StringComparison.OrdinalIgnoreCase))
                throw new DbToolException($"The script must be a .sql file in DB/Changes/{guard.Ticket}/");
            if (!File.Exists(file)) throw new DbToolException($"File not found: {Rel(workspace, file)}");
            var script = File.ReadAllText(file);

            var result = guard.Check(script); // static check first: a refused script never opens a connection
            var cfg = DbConfig.Load(workspace, forChanges: true);
            int timeout = int.TryParse(opts.GetValueOrDefault("timeout"), out var t) && t is > 0 and <= 1800 ? t : 300;

            await using var conn = new SqlConnection(cfg.ConnectionString);
            try { await conn.OpenAsync(); }
            catch (SqlException e) { throw new DbToolException($"Cannot connect to {cfg.Server} / {cfg.Database} ({e.Message.Split('\n')[0]})"); }

            // Rows may only be written into TABLES (created by this script, or earlier suffixed copies): never through a view.
            var createdTables = result.Created.Where(c => c.Kind == "TABLE").Select(c => c.Name).ToHashSet(StringComparer.OrdinalIgnoreCase);
            foreach (var w in result.Writes.DistinctBy(w => w.Name, StringComparer.OrdinalIgnoreCase))
            {
                if (createdTables.Contains(w.Name)) continue;
                await using var q = new SqlCommand("SELECT type FROM sys.objects WHERE object_id = OBJECT_ID(@n)", conn) { CommandTimeout = 30 };
                q.Parameters.AddWithValue("@n", w.Name);
                var type = (await q.ExecuteScalarAsync()) as string;
                if (type?.Trim() != "U")
                    throw new DbToolException($"Refused ({w.Where}): {w.What} {w.Name}: rows may only be written into a table copy (created in this script, or an earlier …_{guard.Tag} table){(type is null ? "; it does not exist" : $"; it is a {type.Trim()} object")}");
            }

            var apply = cmd == "apply";
            var batches = ReadOnlyGuard.SplitBatches(script);
            await using (var x = new SqlCommand("SET XACT_ABORT ON", conn)) await x.ExecuteNonQueryAsync();
            await using var tx = (SqlTransaction)await conn.BeginTransactionAsync(IsolationLevel.ReadCommitted);
            int i = 0;
            try
            {
                foreach (var b in batches)
                {
                    i++;
                    await using var c = new SqlCommand(b, conn, tx) { CommandTimeout = timeout };
                    await c.ExecuteNonQueryAsync();
                }
            }
            catch (SqlException e)
            {
                try { await tx.RollbackAsync(); } catch { /* already rolled back */ }
                Console.WriteLine($"FAILED in batch {i} of {batches.Count}: error {e.Number}, line {e.LineNumber}: {e.Message}");
                Console.WriteLine("Nothing was changed (the whole script was rolled back).");
                return 4;
            }
            if (!apply)
            {
                await tx.RollbackAsync();
                Console.WriteLine($"OK: all {batches.Count} batch(es) ran on {cfg.Server} / {cfg.Database} and were rolled back. Nothing was changed.");
                PrintCreated(result);
                Console.WriteLine($"Apply it with: dotnet run --project DB/KD.DbTools/KD.DbApply -- apply {Rel(workspace, file)} --ticket {guard.Ticket}");
                return 0;
            }
            await tx.CommitAsync();

            var stamp = DateTime.Now.ToString("yyyyMMddHHmm");
            var rollback = Path.Combine(changesDir, $"{SafeName(guard.Ticket)}_ROLLBACK_{stamp}.sql");
            var sb = new StringBuilder()
                .AppendLine($"-- Rollback of {Rel(workspace, file)} (applied {DateTime.Now:yyyy-MM-dd HH:mm} to {cfg.Server} / {cfg.Database} by KD.DbApply).")
                .AppendLine("-- Drops only the NEW objects that script created; existing objects and data were never changed.")
                .AppendLine($"-- Run: dotnet run --project DB/KD.DbTools/KD.DbApply -- apply {Rel(workspace, rollback)} --ticket {guard.Ticket}");
            foreach (var o in result.Created.AsEnumerable().Reverse().DistinctBy(o => o.Name, StringComparer.OrdinalIgnoreCase))
                sb.AppendLine($"DROP {o.Kind} IF EXISTS {o.Name};").AppendLine("GO");
            if (result.Created.Count > 0) File.WriteAllText(rollback, sb.ToString());
            var log = Path.Combine(changesDir, "applied.md");
            if (!File.Exists(log)) File.WriteAllText(log, $"# Database changes applied for {guard.Ticket}\n\n| When | Script | Database | Created | Rollback |\n| --- | --- | --- | --- | --- |\n");
            File.AppendAllText(log, $"| {DateTime.Now:yyyy-MM-dd HH:mm} | {Path.GetFileName(file)} | {cfg.Server} / {cfg.Database} | {string.Join(", ", result.Created.Select(o => o.Name))} | {(result.Created.Count > 0 ? Path.GetFileName(rollback) : "-")} |\n");

            Console.WriteLine($"APPLIED: {batches.Count} batch(es) committed on {cfg.Server} / {cfg.Database}. Existing objects and data were not touched.");
            PrintCreated(result);
            if (result.Created.Count > 0) Console.WriteLine($"Rollback script: {Rel(workspace, rollback)}");
            Console.WriteLine($"Logged in {Rel(workspace, log)}");
            return 0;
        }
        catch (DbToolException e) { Console.Error.WriteLine($"ERROR: {e.Message}"); return 2; }
        catch (SqlException e) { Console.Error.WriteLine($"SQL ERROR {e.Number}: {e.Message}"); return 3; }
    }

    static void PrintCreated(ChangeGuard.Result r)
    {
        if (r.Created.Count == 0) { Console.WriteLine("Creates no objects."); return; }
        Console.WriteLine("New objects: " + string.Join(", ", r.Created.Select(o => $"{o.Kind.ToLowerInvariant()} {o.Name}")));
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
                else if (i + 1 < argv.Length) opts[k] = argv[++i];
                else opts[k] = "";
            }
            else args.Add(argv[i]);
        }
        return (args, opts);
    }

    static string Rel(string root, string p) => Path.GetRelativePath(root, p).Replace('\\', '/');
    static string SafeName(string s) => System.Text.RegularExpressions.Regex.Replace(s, @"[^\w.\-]", "_");
}
