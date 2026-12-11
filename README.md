# KD workspace

The workspace the AGENTOVIX .NET server (`../server-new`) works on. The claude-agents-kit agents (KD-TicketTriage … KD-PRTeamsNotify) expect these sibling projects:

| Folder | Role | Stack |
| --- | --- | --- |
| `Frontier/` | Shared product/library project | depends on contents |
| `KDBE/` | Backend REST API | C# / .NET Core (ASP.NET Core Web API) |
| `KDFE/` | Web frontend | Angular |
| `KDMobile/` | Android mobile app | Flutter |
| `DB/` | Database scripts and stored procedures | MSSQL (T-SQL) |

Each folder is a placeholder: put the real project there (copy it in, or replace the folder with a clone).
Project setup in AGENTOVIX .NET installs the kit here: `CLAUDE.md` + `CLAUDE.kit.md`, `.claude/agents`, `.claude/workflows` (the KD flows), `docs/`, `templates/`, `config/*.example.json`.
