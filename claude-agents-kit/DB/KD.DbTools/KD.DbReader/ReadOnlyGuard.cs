using System.Text;
using System.Text.RegularExpressions;

namespace KD.DbReader;

/// <summary>
/// Static check for ad-hoc SQL: one SELECT (or WITH … SELECT) statement, nothing that writes, executes code, changes the
/// session or reaches other servers. This is the FIRST line of defence; the second is that every command runs inside a
/// transaction that is always rolled back, and the connection asks for read-only intent.
/// </summary>
public static class ReadOnlyGuard
{
    static readonly string[] Forbidden =
    [
        "INSERT", "UPDATE", "DELETE", "MERGE", "TRUNCATE", "DROP", "ALTER", "CREATE", "RENAME",
        "EXEC", "EXECUTE", "SP_EXECUTESQL", "GRANT", "REVOKE", "DENY", "BACKUP", "RESTORE", "DBCC", "KILL", "SHUTDOWN",
        "RECONFIGURE", "OPENROWSET", "OPENQUERY", "OPENDATASOURCE", "OPENXML", "BULK", "INTO", "WAITFOR", "USE", "SET",
        "DECLARE", "BEGIN", "COMMIT", "ROLLBACK", "SAVE", "TRANSACTION", "GO", "CHECKPOINT", "READTEXT", "WRITETEXT", "UPDATETEXT",
        "ENABLE", "DISABLE", "OUTPUT", "NEXT", // NEXT VALUE FOR advances a sequence
    ];

    /// <summary>Throws DbToolException when the SQL is not a single read-only query.</summary>
    public static void CheckQuery(string sql)
    {
        if (string.IsNullOrWhiteSpace(sql)) throw new DbToolException("Give a SELECT query");
        var code = StripCommentsAndStrings(sql).Trim().TrimEnd(';').Trim();
        if (code.Contains(';')) throw new DbToolException("Only ONE statement is allowed (no ';' between statements)");
        var words = Regex.Matches(code, @"[A-Za-z_][A-Za-z0-9_]*|\[[^\]]*\]").Select(m => m.Value.ToUpperInvariant()).ToList();
        if (words.Count == 0 || (words[0] != "SELECT" && words[0] != "WITH"))
            throw new DbToolException("Only SELECT queries (or WITH … SELECT) are allowed: this tool is read-only");
        foreach (var w in words)
        {
            if (Forbidden.Contains(w)) throw new DbToolException($"Refused: \"{w}\" is not allowed in a read-only query");
            if (w.StartsWith("XP_") || w.StartsWith("SP_")) throw new DbToolException($"Refused: system procedure \"{w}\" is not allowed");
        }
        if (Regex.IsMatch(code, @"@@\s*IDENTITY|\bNEWSEQUENTIALID\b", RegexOptions.IgnoreCase)) return; // harmless, just explicit
    }

    /// <summary>Text with comments removed and string / quoted-identifier contents blanked (so words inside them are ignored).</summary>
    public static string StripCommentsAndStrings(string sql)
    {
        var sb = new StringBuilder(sql.Length);
        for (int i = 0; i < sql.Length; i++)
        {
            char c = sql[i];
            if (c == '-' && i + 1 < sql.Length && sql[i + 1] == '-') { while (i < sql.Length && sql[i] != '\n') i++; sb.Append('\n'); continue; }
            if (c == '/' && i + 1 < sql.Length && sql[i + 1] == '*')
            {
                int depth = 1; i += 2;
                while (i < sql.Length && depth > 0)
                {
                    if (sql[i] == '/' && i + 1 < sql.Length && sql[i + 1] == '*') { depth++; i += 2; }
                    else if (sql[i] == '*' && i + 1 < sql.Length && sql[i + 1] == '/') { depth--; i += 2; }
                    else i++;
                }
                i--; sb.Append(' '); continue;
            }
            if (c == '\'')
            {
                sb.Append("''"); i++;
                while (i < sql.Length) { if (sql[i] == '\'') { if (i + 1 < sql.Length && sql[i + 1] == '\'') { i += 2; continue; } break; } i++; }
                continue;
            }
            if (c == '"') { sb.Append("\"x\""); i++; while (i < sql.Length && sql[i] != '"') i++; continue; }
            sb.Append(c);
        }
        return sb.ToString();
    }

    /// <summary>
    /// A change script may be compile-checked (SET NOEXEC ON: parsed and compiled, never executed) only when it cannot
    /// switch that setting off or reach another database/server.
    /// </summary>
    public static void CheckCompileOnly(string script)
    {
        var code = StripCommentsAndStrings(script).ToUpperInvariant();
        foreach (var bad in new[] { "NOEXEC", "PARSEONLY", "FMTONLY", "SHOWPLAN" })
            if (Regex.IsMatch(code, $@"\b{bad}\b")) throw new DbToolException($"Refused: the script must not change {bad}");
        if (Regex.IsMatch(code, @"\bUSE\b\s+\[?\w")) throw new DbToolException("Refused: the script must not switch databases (USE)");
        if (Regex.IsMatch(code, @"\b(OPENROWSET|OPENQUERY|OPENDATASOURCE)\b")) throw new DbToolException("Refused: the script must not reach other servers");
    }

    /// <summary>Split a script on GO lines (like SSMS / sqlcmd).</summary>
    public static List<string> SplitBatches(string script) =>
        Regex.Split(script, @"^\s*GO\s*(?:\d+)?\s*;?\s*$", RegexOptions.Multiline | RegexOptions.IgnoreCase)
             .Where(b => !string.IsNullOrWhiteSpace(b)).ToList();
}
