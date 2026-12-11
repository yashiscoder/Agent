# Code search: find the method fast (KDFE → KDBE → DB)

Every agent uses these recipes **before** opening files: search first, then `Read` only the lines around the hit (`offset`/`limit`). Never read a whole service, controller or repository to "look around" — KDFE has ~260 services and ~260 views, KDBE ~250 controllers.

**Tools, in this order (nothing extra has to be installed):**
1. Claude's built-in **Grep** (ripgrep) and **Glob** tools — always available, fastest, no permission prompt. Use `output_mode: "content"` with `-n` for `file:line`, `glob` to narrow (`**/*.cs`, `**/*.service.ts`), `head_limit` to keep output small.
2. Fallback in **Bash** (Git Bash on Windows provides them): `grep -rn` / `grep -rln` and `find … -name`. Always exclude build output: `--exclude-dir={node_modules,bin,obj,dist,.angular}`. Never use `find` with `-exec`/`-delete`.

Paths (relative to the workspace root):

| Short | Path |
| --- | --- |
| `$FE` | `KDFE/KD_App/Kaushal_Darpan_Application/src/app` |
| `$BE` | `KDBE/KD_API` |
| Controllers | `$BE/Kaushal_Darpan.Api/Controllers/<Name>Controller.cs` (`[Route("api/[controller]")]`) |
| Repositories | `$BE/Kaushal_Darpan.Infra/Repositories/<Name>Repository.cs` (ADO.NET, `command.CommandText = "USP_…"`) |
| FE services | `$FE/Services/<Area>/<name>.service.ts` (`APIUrl = this.appsettingConfig.apiURL + "<Controller>"`) |
| FE pages | `$FE/Views/<page>/<page>.component.ts` · routes in `$FE/app-routing.module.ts` |

## Top-down: page → SP (investigation)

| Hop | Find | Grep (built-in) / Bash fallback |
| --- | --- | --- |
| 1. URL → module | the route path | Grep `path: 'Grievance'` in `$FE/app-routing.module.ts` · `grep -n "path: 'Grievance'" $FE/app-routing.module.ts` |
| 2. Page → handler | the method a button calls | Grep `(click)="` in `$FE/Views/<page>/*.html`, then `async <Method>(` in the `.component.ts` |
| 3. Component → service | the service call | Grep `Service\.<Method>(` in the component · `grep -n "Service\.GetGrievanceData(" $FE/Views/grievance/*.ts` |
| 4. Service → endpoint | controller + action | Grep `APIUrl\s*=` and `/<Action>` in the service · `grep -n "APIUrl =\|/GetGrievanceData" $FE/Services/Grievance/*.ts` → `Grivience` + `GetGrievanceData` |
| 5. Endpoint → action | the C# action | Grep `Http(Get|Post|Put|Delete)\("<Action>"` in `<Controller>Controller.cs` · `grep -rn 'HttpPost("GetAllData")' $BE/Kaushal_Darpan.Api/Controllers/GrivienceController.cs` (no route attribute → the method name) |
| 6. Action → repository | the repository method | Grep `_unitOfWork\.\w+\.<Method>(` in the action, then `Task<.*> <Method>(` in `$BE/Kaushal_Darpan.Infra/Repositories` |
| 7. Repository → SP | the SP name and params | Grep `CommandText = "` (± 30 lines) in that method · `grep -n 'CommandText = "' $BE/Kaushal_Darpan.Infra/Repositories/GrivienceRepository.cs` |
| 8. SP → body | the T-SQL | `docs/db-mapping.md` first; then `DB/StoredProcedures/dbo.<SP>.sql`; live: `dotnet run --project DB/KD.DbTools/KD.DbReader -- sp <SP>` |

## Bottom-up: SP / endpoint → every page (impact list)

```bash
FE=KDFE/KD_App/Kaushal_Darpan_Application/src/app; BE=KDBE/KD_API; X='--exclude-dir={node_modules,bin,obj,dist,.angular}'
grep -rn "USP_Grivience_GetData" $BE --include=*.cs $X                     # SP → repository methods (C#)
dotnet run --project DB/KD.DbTools/KD.DbReader -- deps USP_Grivience_GetData   # SP ↔ other SPs/views (database side)
grep -rn "iGrivienceRepository\.GetAllData(" $BE --include=*.cs $X          # repository method → controller actions
grep -rn "apiURL + \"Grivience\"" $FE --include=*.ts $X                     # controller → FE services using it
grep -rn "/GetAllData[\`'\"]" $FE/Services --include=*.ts $X                 # action → FE service methods
grep -rl "GrievanceService" $FE/Views --include=*.ts | xargs grep -n "\.GetAllData("   # service method → pages (the injected
                                                                            # variable name differs per component; skip // lines)
grep -rn "Grievance" KDMobile/lib --include=*.dart $X                       # same endpoint in the mobile app
```

## Unexpected navigation / redirect / 404 (check ALL of these before "not reproducible")

A button whose handler has no `router.navigate`, is `type="button"` and sits outside a `<form>` can **still** redirect: the navigation often happens **after the API answers**, far from the button. A "redirects to 404" or a URL ending in `/**` almost always comes from here, not from a stale build.

```bash
FE=KDFE/KD_App/Kaushal_Darpan_Application/src/app; BE=KDBE/KD_API
grep -rnE "navigate(ByUrl)?\(\s*\[?['\"]" $FE --include=*.ts --exclude-dir={node_modules,Views}   # every app-wide redirect (interceptors, guards, services)
grep -rlE "implements (HttpInterceptor|CanActivate)|CanActivateFn|HttpInterceptorFn" $FE --include=*.ts   # interceptors + guards
grep -n -B3 'HttpPost("<Action>")' $BE/Kaushal_Darpan.Api/Controllers/<Controller>Controller.cs        # [RoleActionFilter(...)] on the action
grep -rln "UN_AUTH_ROLE" $BE --include=*.cs --exclude-dir={bin,obj}                                    # what makes the API say "UNAUTHROLE"
```

Known KD chain: `Services/Loader/loader.interceptor.ts` sends any API answer with `Data = "UNAUTHROLE"` to `router.navigate(['/**'])` = the "404 - Page not found" page. KDBE answers `UNAUTHROLE` from `RoleActionFilter` (the request's `RoleID` is not in the action's `[RoleActionFilter(EnumRole…)]` list) and from `PGMKMiddleware`. Separately, `GetMenuPermission()` in a component's `ngOnInit` sends roles missing from the DB menu list (`GetAllowedRoleForMenu`) to `/dashboard`. The page's menu roles (database) and the API's role list (C# attribute) can disagree, so a page can open for a role whose API calls are then refused.

So for any redirect report: (1) find the API calls the click makes, (2) check the action's `RoleActionFilter` roles, (3) **ask/record the reporter's role** (`RoleID`), (4) only then decide. "Not reproducible" is allowed only after all four.

## Common one-liners

| Need | Built-in Grep / Glob | Bash fallback |
| --- | --- | --- |
| C# method definition | Grep `(public|private|protected|internal).*\b<Name>\s*\(` glob `**/*.cs` | `grep -rnE "(public\|private\|protected).*\bGetAllData\s*\(" $BE --include=*.cs` |
| TS method definition | Grep `^\s*(public\s+|private\s+)?(async\s+)?<Name>\s*\(` glob `**/*.ts` | `grep -rnE "^\s*(public \|private )?(async )?GetGrievanceData\s*\(" $FE --include=*.ts` |
| Component of a selector | Grep `selector: 'app-<x>'` | `grep -rn "selector: 'app-grievance'" $FE` |
| Where a model property is used | Grep `\.<Prop>\b` glob `**/*.{ts,html}` | `grep -rn "\.StatusID\b" $FE --include=*.ts --include=*.html` |
| C# model / DTO | Glob `**/Kaushal_Darpan.Models/**/*<Name>*.cs` | `find $BE/Kaushal_Darpan.Models -name "*Grivience*.cs"` |
| Files by name | Glob `**/*grievance*` | `find $FE -iname "*grievance*" -not -path "*/node_modules/*"` |
| Which SPs use a table/column | — | `dotnet run --project DB/KD.DbTools/KD.DbReader -- find Tran_Grievance` |
| Text in exported SPs (offline) | Grep `<text>` path `DB/StoredProcedures` | `grep -rln "StatusID = 208" DB/StoredProcedures` |

Rules: cite every hop as `file:line`; ignore hits on commented-out lines (`//`, `<!-- -->`, `--`), which are common here; when a search returns more than ~30 hits, narrow it (path, glob, exact `"<Action>"` with quotes) instead of reading them all; names in this codebase are often misspelt consistently (`Grivience`, `Grievance`) — search both spellings when a hop finds nothing.
