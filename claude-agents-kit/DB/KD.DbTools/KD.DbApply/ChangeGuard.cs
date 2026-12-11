using System.Globalization;
using System.Text.RegularExpressions;
using KD.DbReader;

namespace KD.DbApply;

/// <summary>
/// The rule for agent database changes: ADDITIVE ONLY, so existing objects and existing data are never touched.
///   * Every object a script creates is NEW and named  &lt;name&gt;_&lt;yyyyMMddHHmm&gt;_Grievance&lt;ticket&gt;
///     (e.g. USP_M_PostServiceType_Insert_202612051430_GrievanceBTER20260002).
///   * A changed SP is a new copy under that name; KDBE's fix branch calls the new name. The original SP stays as it is.
///   * A table the fix must change is copied WITH its data (SELECT * INTO &lt;Table&gt;_…_Grievance… FROM &lt;Table&gt;),
///     and only the copy is altered or written to.
///   * Every write (INSERT / UPDATE / DELETE / MERGE / TRUNCATE / SELECT … INTO / OUTPUT … INTO), in the script and in
///     the body of a new SP, must target a suffixed object, a #temp table or a @table variable. EXEC may call only a
///     suffixed SP. Anything else (ALTER / DROP of existing objects, triggers, dynamic SQL, USE, permissions, other
///     databases) is refused before anything runs.
/// The check is deliberately strict: a refused script is rewritten, never forced through.
/// </summary>
public sealed class ChangeGuard
{
    public string Ticket { get; }
    public string Tag { get; }
    readonly Regex suffix;

    public ChangeGuard(string ticket)
    {
        if (string.IsNullOrWhiteSpace(ticket)) throw new DbToolException("Give the ticket: --ticket <ID> (e.g. --ticket GRV-BTER-2026-0002)");
        Ticket = ticket.Trim();
        Tag = TagFor(Ticket);
        suffix = new Regex($@"_(?<ts>\d{{12}})_{Regex.Escape(Tag)}$", RegexOptions.IgnoreCase);
    }

    /// <summary>"Grievance" + the ticket id without its GRV- prefix and without separators: GRV-BTER-2026-0002 → GrievanceBTER20260002.</summary>
    public static string TagFor(string ticket)
    {
        var t = Regex.Replace(ticket.Trim(), @"^GRV[-_ ]?", "", RegexOptions.IgnoreCase);
        t = Regex.Replace(t, @"[^A-Za-z0-9]", "");
        if (t == "") throw new DbToolException($"The ticket \"{ticket}\" has no letters or digits");
        return "Grievance" + t.ToUpperInvariant();
    }

    /// <summary>The new name for an object: its own name (schema, brackets and an earlier suffix removed) + _yyyyMMddHHmm_Grievance&lt;ticket&gt;.</summary>
    public string NewName(string original, DateTime now)
    {
        var bare = BareName(original);
        bare = Regex.Replace(bare, @"_\d{12}_Grievance[A-Za-z0-9]+$", "", RegexOptions.IgnoreCase);
        var name = $"{bare}_{now:yyyyMMddHHmm}_{Tag}";
        if (name.Length > 128) throw new DbToolException($"The new name would be {name.Length} characters (SQL Server allows 128): {name}");
        return name;
    }

    public bool IsSuffixed(string name)
    {
        var m = suffix.Match(BareName(name));
        return m.Success && DateTime.TryParseExact(m.Groups["ts"].Value, "yyyyMMddHHmm", CultureInfo.InvariantCulture, DateTimeStyles.None, out _);
    }

    static string BareName(string name)
    {
        var parts = SplitName(name);
        return parts[^1];
    }

    static List<string> SplitName(string name) =>
        Regex.Matches(name.Trim(), @"\[[^\]]+\]|[^.\s]+").Select(m => m.Value.Trim('[', ']').Trim()).Where(p => p != "").ToList();

    // An object name: up to 4 parts, each [bracketed] or a plain identifier (#temp and @variables included).
    const string Name = @"(?<name>(?:\[[^\]]+\]|[#@A-Za-z_][\w#@$]*)(?:\s*\.\s*(?:\[[^\]]+\]|[A-Za-z_][\w$]*)){0,3})";
    const string Top = @"(?:TOP\s*\(\s*[^)]*\)\s*(?:PERCENT\s+)?)?";
    static readonly RegexOptions O = RegexOptions.IgnoreCase | RegexOptions.Singleline;

    // Statements that write rows into an object that must already be a TABLE (checked against the database at apply time,
    // so a suffixed view over an existing table can never be written through).
    static readonly (string What, Regex Re)[] WriteTargets =
    [
        ("INSERT", new(@"\bINSERT\s+" + Top + @"(?:INTO\s+)?" + Name, O)),
        ("UPDATE", new(@"(?<!\b(?:ON|FOR)\s+)\bUPDATE\s+" + Top + Name, O)),
        ("DELETE", new(@"(?<!\bON\s+)\bDELETE\s+" + Top + @"(?:FROM\s+)?" + Name, O)),
        ("MERGE", new(@"\bMERGE\s+" + Top + @"(?:INTO\s+)?" + Name, O)),
        ("TRUNCATE", new(@"\bTRUNCATE\s+TABLE\s+" + Name, O)),
        ("OUTPUT … INTO", new(@"\bOUTPUT\b(?:(?!\b(?:SELECT|INSERT|UPDATE|DELETE|MERGE)\b).)*?\bINTO\s+" + Name, O)),
    ];
    // SELECT … INTO <new table>: creates a copy (with its data).
    static readonly Regex SelectInto = new(@"\bSELECT\b(?:(?!\b(?:FROM|SELECT|INSERT|UPDATE|DELETE|MERGE)\b|;).)*?\bINTO\s+" + Name, O);
    // Any INTO at all (also FETCH … INTO @v): the target must be suffixed, #temp or @variable.
    static readonly Regex AnyInto = new(@"\bINTO\s+" + Name, O);

    static readonly Regex Ddl = new(@"\b(?<verb>CREATE(?:\s+OR\s+ALTER)?|ALTER|DROP)\s+(?<kind>[A-Za-z]+)", O);
    static readonly Regex DdlObject = new(@"\b(?:CREATE(?:\s+OR\s+ALTER)?|ALTER|DROP)\s+(?<kind>PROC|PROCEDURE|FUNCTION|VIEW|TABLE)\s+(?:IF\s+EXISTS\s+)?" + Name, O);
    static readonly Regex IndexOn = new(@"\bINDEX\s+(?:\[[^\]]+\]|[\w$]+|ALL)\s+ON\s+" + Name, O);
    static readonly Regex Exec = new(@"\bEXEC(?:UTE)?\b\s*(?:@\w+\s*=\s*)?(?<target>\(|@|AS\b|" + Name + ")", O);
    static readonly string[] AllowedDdlKinds = ["PROC", "PROCEDURE", "FUNCTION", "VIEW", "TABLE", "INDEX", "UNIQUE", "CLUSTERED", "NONCLUSTERED"];

    static readonly (Regex Re, string Why)[] Forbidden =
    [
        (new(@"\bUSE\s+[\[\w]", O), "switching databases (USE)"),
        (new(@"\b(GRANT|REVOKE|DENY)\b", O), "permission changes"),
        (new(@"\b(BACKUP|RESTORE|DBCC|KILL|SHUTDOWN|RECONFIGURE|CHECKPOINT)\b", O), "server administration"),
        (new(@"\b(OPENROWSET|OPENQUERY|OPENDATASOURCE)\b|\bBULK\s+INSERT\b", O), "reaching other servers or files"),
        (new(@"\b(XP_\w+|SP_EXECUTESQL|SP_RENAME|SP_CONFIGURE)\b", O), "system procedures and dynamic SQL"),
        (new(@"\bTRIGGER\b", O), "triggers (they would run on existing tables)"),
        (new(@"\b(ENABLE|DISABLE)\s+TRIGGER\b", O), "enabling or disabling triggers"),
        (new(@"\b(NOEXEC|PARSEONLY|FMTONLY|SHOWPLAN_\w+)\b", O), "changing how the script is checked"),
        (new(@"\bWRITETEXT\b|\bUPDATETEXT\b", O), "text writes"),
    ];

    public sealed record Created(string Kind, string Name);
    public sealed record Write(string What, string Name, string Where);
    public sealed record Result(List<Created> Created, List<Write> Writes);

    /// <summary>
    /// Checks a whole script; returns the objects it creates (for the rollback file) and the tables it writes rows into
    /// (which must be tables: verified against the database by the caller). Throws on the first problem.
    /// </summary>
    public Result Check(string script)
    {
        var created = new List<Created>();
        var writes = new List<Write>();
        var batches = ReadOnlyGuard.SplitBatches(script);
        if (batches.Count == 0) throw new DbToolException("The script is empty");
        for (int b = 0; b < batches.Count; b++)
        {
            var code = ReadOnlyGuard.StripCommentsAndStrings(batches[b]);
            string Where(int idx) => $"batch {b + 1}, line {code[..Math.Min(idx, code.Length)].Count(c => c == '\n') + 1}";

            foreach (var (re, why) in Forbidden)
            {
                var m = re.Match(code);
                if (m.Success) throw new DbToolException($"Refused ({Where(m.Index)}): {why} is not allowed: \"{m.Value.Trim()}\"");
            }
            if (code.Contains('"')) throw new DbToolException($"Refused (batch {b + 1}): use [brackets], not \"double quotes\", for names (so every name can be checked)");

            foreach (Match m in Ddl.Matches(code))
            {
                var kind = m.Groups["kind"].Value.ToUpperInvariant();
                if (!AllowedDdlKinds.Contains(kind))
                    throw new DbToolException($"Refused ({Where(m.Index)}): \"{m.Value.Trim()}\" is not allowed. Only new procedures, functions, views, tables (copies) and indexes on them, named …_{Tag}.");
            }
            foreach (Match m in DdlObject.Matches(code))
            {
                var kind = m.Groups["kind"].Value.ToUpperInvariant();
                var name = m.Groups["name"].Value;
                var verb = m.Value.TrimStart().Split(' ', 2)[0].ToUpperInvariant();
                CheckTarget(name, Where(m.Index), $"{verb} {kind}", allowTemp: kind == "TABLE");
                if (verb == "CREATE" && !IsTemp(name)) created.Add(new(kind is "PROC" ? "PROCEDURE" : kind, Qualified(name)));
            }
            foreach (Match m in IndexOn.Matches(code)) CheckTarget(m.Groups["name"].Value, Where(m.Index), "INDEX … ON", allowTemp: true);

            foreach (Match m in AnyInto.Matches(code)) CheckTarget(m.Groups["name"].Value, Where(m.Index), "INTO", allowTemp: true);
            foreach (Match m in SelectInto.Matches(code))
            {
                var name = m.Groups["name"].Value;
                CheckTarget(name, Where(m.Index), "SELECT … INTO", allowTemp: true);
                if (!IsTemp(name) && !created.Any(c => string.Equals(c.Name, Qualified(name), StringComparison.OrdinalIgnoreCase)))
                    created.Add(new("TABLE", Qualified(name)));
            }
            foreach (var (what, re) in WriteTargets)
            {
                foreach (Match m in re.Matches(code))
                {
                    var name = m.Groups["name"].Value;
                    CheckTarget(name, Where(m.Index), what, allowTemp: true);
                    if (!IsTemp(name)) writes.Add(new(what, Qualified(name), Where(m.Index)));
                }
            }
            foreach (Match m in Exec.Matches(code))
            {
                var t = m.Groups["target"].Value;
                if (t == "(" || t == "@" || t.Equals("AS", StringComparison.OrdinalIgnoreCase))
                    throw new DbToolException($"Refused ({Where(m.Index)}): dynamic SQL and EXECUTE AS are not allowed (every statement must be checkable)");
                if (!IsSuffixed(t))
                    throw new DbToolException($"Refused ({Where(m.Index)}): EXEC {t.Trim()}: an existing procedure may write to existing data. Make a new copy named …_{Tag} and call that.");
            }
        }
        return new Result(created, writes);
    }

    static bool IsTemp(string name) { var n = name.Trim(); return n.StartsWith('#') || n.StartsWith('@'); }

    static string Qualified(string name)
    {
        var p = SplitName(name);
        return p.Count == 1 ? $"[dbo].[{p[0]}]" : $"[{p[^2]}].[{p[^1]}]";
    }

    void CheckTarget(string name, string where, string what, bool allowTemp)
    {
        var n = name.Trim();
        if (allowTemp && IsTemp(n)) return;
        var parts = SplitName(n);
        if (parts.Count > 2) throw new DbToolException($"Refused ({where}): {what} {n}: names with a database or server part are not allowed");
        if (!IsSuffixed(n))
            throw new DbToolException($"Refused ({where}): {what} {n}: only NEW objects named <name>_<yyyyMMddHHmm>_{Tag} may be created or changed " +
                "(existing objects and data are never touched; for a table, copy it first: SELECT * INTO [dbo].[<Table>_<yyyyMMddHHmm>_" + Tag + "] FROM [dbo].[<Table>]; " +
                "write UPDATE/DELETE with the full table name, not an alias)");
    }
}
