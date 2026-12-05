using GrabLog.Models;
using GrabLog.Services;
using Microsoft.AspNetCore.HttpOverrides;
using Microsoft.AspNetCore.StaticFiles;

var builder = WebApplication.CreateBuilder(args);

builder.Services.AddRazorPages();
builder.Services.AddHttpClient<SupabaseClient>(c =>
{
    c.Timeout = TimeSpan.FromSeconds(12);
});
builder.Services.AddScoped<LogService>();
builder.Services.AddScoped<NotificationService>();
builder.Services.AddScoped<ToolService>();
builder.Services.AddScoped<AuthService>();
builder.Services.AddScoped<AlertService>();
builder.Services.AddSingleton<EmailService>();
builder.Services.AddHttpContextAccessor();
builder.Services.AddDistributedMemoryCache();

// Session cookies that work on Railway HTTPS
builder.Services.AddSession(options =>
{
    options.IdleTimeout = TimeSpan.FromHours(12);
    options.Cookie.Name = ".GrabLog.Session";
    options.Cookie.HttpOnly = true;
    options.Cookie.IsEssential = true;
    options.Cookie.SameSite = SameSiteMode.Lax;
    options.Cookie.SecurePolicy = CookieSecurePolicy.SameAsRequest;
});

// Railway / reverse proxy
builder.Services.Configure<ForwardedHeadersOptions>(options =>
{
    options.ForwardedHeaders = ForwardedHeaders.XForwardedFor | ForwardedHeaders.XForwardedProto;
    options.KnownNetworks.Clear();
    options.KnownProxies.Clear();
});

var app = builder.Build();

app.UseForwardedHeaders();

var contentTypes = new FileExtensionContentTypeProvider();
contentTypes.Mappings[".webmanifest"] = "application/manifest+json";
app.UseStaticFiles(new StaticFileOptions
{
    ContentTypeProvider = contentTypes,
    OnPrepareResponse = ctx =>
    {
        // allow CSS/JS to refresh after deploy
        if (ctx.File.Name.EndsWith(".css") || ctx.File.Name.EndsWith(".js"))
        {
            ctx.Context.Response.Headers["Cache-Control"] = "no-cache, must-revalidate";
        }
    }
});

app.UseRouting();
app.UseSession();
app.MapRazorPages();

app.MapGet("/api/notifications", async (HttpContext ctx, NotificationService notifs) =>
{
    var email = ctx.Session.GetString("UserEmail");
    if (string.IsNullOrEmpty(email))
        return Results.Json(new { error = "Not logged in" }, statusCode: 401);

    var role = ctx.Session.GetString("UserRole") ?? "member";
    try
    {
        var items = await notifs.GetRecentAsync(20);
        items = items.Where(n => n.ForRole == "all" || n.ForRole == role).ToList();
        var payload = items.Select(n => new
        {
            id = n.Id?.ToString(),
            type = n.Type,
            title = n.Title,
            message = n.Message,
            is_read = n.IsRead,
            created_at = n.CreatedAt
        });
        return Results.Json(payload);
    }
    catch (Exception ex)
    {
        return Results.Json(new { error = ex.Message }, statusCode: 500);
    }
});

// Normalize RFID hex for reliable comparison (uppercase, no colons/spaces/dashes)
static string NormRfid(string? s)
{
    if (string.IsNullOrWhiteSpace(s)) return "";
    return s.Trim().ToUpperInvariant().Replace(":", "").Replace(" ", "").Replace("-", "");
}

// ESP32 RFID kiosk → borrow / return
// Called only after hardware TX_SUCCESS (load cell + door sequence already verified).
app.MapPost("/api/kiosk/log-transaction", async (HttpContext ctx, KioskTransactionRequest body, ToolService tools, SupabaseClient db) =>
{
    var email = ctx.Session.GetString("UserEmail");
    if (string.IsNullOrEmpty(email))
    {
        return Results.Json(new
        {
            ok = false,
            error = "Session expired or not logged in. Refresh the page, log in again, then Connect Kiosk."
        }, statusCode: 401);
    }

    var action = (body.ActionType ?? "").Trim().ToUpperInvariant();
    var sessionName = ctx.Session.GetString("UserName") ?? "Kiosk";
    var role = ctx.Session.GetString("UserRole") ?? "member";
    var isAdmin = string.Equals(role, "admin", StringComparison.OrdinalIgnoreCase);

    // Prefer real RFID hex from ESP32; never store numeric DB user ids as card UID
    var cardUid = NormRfid(body.CardUID);
    // Reject values that look like internal numeric IDs (e.g. "1") instead of hex UIDs
    if (cardUid.Length > 0 && cardUid.Length <= 2 && cardUid.All(char.IsDigit))
        cardUid = "";

    var userName = string.IsNullOrWhiteSpace(body.UserName) ? sessionName : body.UserName.Trim();

    // Resolve operator name from registered RFID when possible
    if (!string.IsNullOrEmpty(cardUid))
    {
        try
        {
            var ops = await db.GetAsync<Operator>("operators",
                $"select=name,rfid_uid&rfid_uid=eq.{Uri.EscapeDataString(cardUid)}");
            var match = ops.FirstOrDefault(o => NormRfid(o.RfidUid) == cardUid);
            if (match != null && !string.IsNullOrWhiteSpace(match.Name))
                userName = match.Name.Trim();
        }
        catch { /* keep session / body name */ }
    }

    if (action is not ("BORROW" or "RETURN"))
        return Results.Json(new { ok = false, error = "actionType must be BORROW or RETURN" }, statusCode: 400);

    try
    {
        var all = await tools.GetAllAsync();
        Tool? tool = null;

        if (!string.IsNullOrWhiteSpace(body.ToolId))
            tool = all.FirstOrDefault(t => t.Id.Equals(body.ToolId, StringComparison.OrdinalIgnoreCase));

        if (tool == null && !string.IsNullOrEmpty(cardUid))
            tool = all.FirstOrDefault(t => t.Id.Equals(cardUid, StringComparison.OrdinalIgnoreCase));

        if (tool == null)
        {
            return Results.Json(new
            {
                ok = false,
                error = "No matching tool. Click BORROW or RETURN on a tool card first, then scan.",
                cardUID = cardUid,
                userName,
                action
            });
        }

        if (action == "BORROW")
        {
            if (tool.Status == "disposed")
                return Results.Json(new { ok = false, error = $"{tool.Name} is disposed.", toolId = tool.Id });

            // Consumables (TD-001): idempotent — already empty/needs restock → ignore duplicate
            if (ToolService.IsConsumable(tool.Id))
            {
                var cst = (tool.Status ?? "").ToLowerInvariant();
                if (cst is "needsrestock" or "restockrequested")
                {
                    return Results.Json(new
                    {
                        ok = true,
                        ignored = true,
                        message = $"Consumable {tool.Id} already empty (status={cst}) — duplicate BORROW ignored",
                        toolId = tool.Id,
                        toolName = tool.Name,
                        action = "BORROW",
                        consumable = true,
                        status = cst,
                        cardUID = cardUid
                    });
                }
                await tools.DispenseConsumableAsync(tool.Id, userName, email, string.IsNullOrEmpty(cardUid) ? null : cardUid);
                return Results.Json(new
                {
                    ok = true,
                    message = $"Dispensed consumable {tool.Name} ({tool.Id}) for {userName}",
                    toolId = tool.Id,
                    toolName = tool.Name,
                    action = "BORROW",
                    consumable = true,
                    cardUID = cardUid
                });
            }

            // Returnable tools: ignore BORROW if already borrowed (idempotent)
            if (tool.Status is "inuse" or "overdue")
            {
                return Results.Json(new
                {
                    ok = true,
                    ignored = true,
                    message = $"{tool.Name} already borrowed — duplicate BORROW ignored",
                    toolId = tool.Id,
                    toolName = tool.Name,
                    action = "BORROW",
                    status = tool.Status,
                    cardUID = cardUid
                });
            }

            await tools.BorrowAsync(tool.Id, userName, email, string.IsNullOrEmpty(cardUid) ? null : cardUid);
            return Results.Json(new
            {
                ok = true,
                message = $"Borrowed {tool.Name} ({tool.Id}) for {userName}",
                toolId = tool.Id,
                toolName = tool.Name,
                action = "BORROW",
                cardUID = cardUid
            });
        }
        else
        {
            if (ToolService.IsConsumable(tool.Id))
                return Results.Json(new { ok = false, error = "Slot 1 (Consumables) is one-time-use only — no return needed.", toolId = tool.Id });
            // Idempotent RETURN: already available → ignore
            if (tool.Status is not ("inuse" or "overdue"))
            {
                return Results.Json(new
                {
                    ok = true,
                    ignored = true,
                    message = $"{tool.Name} already available — duplicate RETURN ignored",
                    toolId = tool.Id,
                    toolName = tool.Name,
                    action = "RETURN",
                    status = tool.Status,
                    cardUID = cardUid
                });
            }

            var ownerCard = NormRfid(tool.BorrowedCardUid);
            var cardMatches = !string.IsNullOrEmpty(ownerCard)
                && !string.IsNullOrEmpty(cardUid)
                && ownerCard == cardUid;
            var ownerUnknown = string.IsNullOrEmpty(ownerCard);

            // Only original borrower RFID (or Admin session) may complete return in DB
            if (!cardMatches && !isAdmin && !ownerUnknown)
            {
                return Results.Json(new
                {
                    ok = false,
                    error = "Access Denied: Only the original borrower can return this tool",
                    toolId = tool.Id,
                    ownerCard,
                    scannedCard = cardUid
                }, statusCode: 403);
            }

            await tools.ReturnAsync(tool.Id, userName, email, string.IsNullOrEmpty(cardUid) ? null : cardUid);
            return Results.Json(new
            {
                ok = true,
                message = $"Returned {tool.Name} ({tool.Id}) by {userName}",
                toolId = tool.Id,
                toolName = tool.Name,
                action = "RETURN",
                cardUID = cardUid
            });
        }
    }
    catch (Exception ex)
    {
        return Results.Json(new { ok = false, error = ex.Message }, statusCode: 500);
    }
});



// Security alerts — deduped persistence for Alert Desk
app.MapPost("/api/kiosk/security-alert", async (HttpContext ctx, AlertService alerts, LogService logs) =>
{
    if (string.IsNullOrEmpty(ctx.Session.GetString("UserEmail")))
        return Results.Json(new { ok = false, error = "Not logged in" }, statusCode: 401);
    try
    {
        using var reader = new StreamReader(ctx.Request.Body);
        var body = await reader.ReadToEndAsync();
        using var doc = System.Text.Json.JsonDocument.Parse(string.IsNullOrWhiteSpace(body) ? "{}" : body);
        var root = doc.RootElement;
        string G(string k) => root.TryGetProperty(k, out var v) ? (v.GetString() ?? "") : "";

        var eventType = (G("eventType") ?? "THEFT_ALERT").Trim().ToUpperInvariant();
        var toolId = G("toolId");
        var raw = G("rawMessage");
        if (string.IsNullOrEmpty(raw)) raw = G("message");
        var description = G("description");
        var uid = G("uid");

        // Borrowed-slot protection: only Available tools can raise slot theft / weight tamper
        if (eventType is "STOLEN_SLOT" or "SLOT_THEFT" or "WEIGHT_MISMATCH" or "THEFT_ALERT" or "THEFT")
        {
            if (!string.IsNullOrWhiteSpace(toolId) && !toolId.Equals("MAIN_DOOR", StringComparison.OrdinalIgnoreCase))
            {
                try
                {
                    var toolsSvc = ctx.RequestServices.GetService(typeof(ToolService)) as ToolService;
                    if (toolsSvc != null)
                    {
                        var allTools = await toolsSvc.GetAllAsync();
                        var t = allTools.FirstOrDefault(x => x.Id.Equals(toolId, StringComparison.OrdinalIgnoreCase));
                        if (t != null)
                        {
                            var st = (t.Status ?? "").ToLowerInvariant();
                            if (st is "inuse" or "overdue" or "borrowed")
                            {
                                return Results.Json(new
                                {
                                    ok = true,
                                    ignored = true,
                                    reason = "Tool is currently borrowed — theft/tamper ignored"
                                });
                            }
                        }
                    }
                }
                catch { /* fail open to still log if lookup fails? prefer ignore on error no — fail closed for safety of noise */ }
            }
        }


        string alertKey, severity, alertType, title, desc;

        switch (eventType)
        {
            case "MAIN_DOOR_BREACH":
            case "MAIN_DOOR":
                alertKey = "MAIN_DOOR";
                severity = "critical";
                alertType = "main_door";
                title = "Security Breach: Main Kiosk Door Forced Open";
                desc = string.IsNullOrEmpty(description)
                    ? "Main cabinet door lost microswitch contact without an authorized session."
                    : description;
                toolId = string.IsNullOrEmpty(toolId) ? "MAIN_DOOR" : toolId;
                break;
            case "STOLEN_SLOT":
            case "SLOT_THEFT":
                alertKey = "STOLEN:" + (toolId ?? "UNKNOWN").ToUpperInvariant();
                severity = "critical";
                alertType = "theft";
                title = "Slot Theft Detected";
                desc = string.IsNullOrEmpty(description)
                    ? $"Unauthorized removal of {AlertService.SlotLabel(toolId)} (including while main door was open)."
                    : description;
                break;
            case "WEIGHT_MISMATCH":
            case "WEIGHT_TAMPER":
                alertKey = "WEIGHT:" + (toolId ?? "UNKNOWN").ToUpperInvariant();
                severity = "critical";
                alertType = "weight_mismatch";
                title = "Slot Tamper / Weight Shift";
                desc = string.IsNullOrEmpty(description)
                    ? $"Weight outside ±25.0g tolerance for {AlertService.SlotLabel(toolId)}."
                    : description;
                break;
            case "RETURN_WEIGHT_MISMATCH":
                alertKey = "RETURN_WEIGHT:" + (toolId ?? "UNKNOWN").ToUpperInvariant();
                severity = "warning";
                alertType = "return_weight_mismatch";
                title = "Return Weight Mismatch — Door Held Open";
                desc = string.IsNullOrEmpty(description)
                    ? $"Returned tool weight does not match reference (±25.0g). Place the correct tool in {AlertService.SlotLabel(toolId)}. Door stays open until verified for 3 seconds."
                    : description;
                break;
            case "UNAUTHORIZED_RETURN":
                alertKey = "UNAUTH_RETURN:" + (string.IsNullOrEmpty(uid) ? (toolId ?? "UNKNOWN") : uid).ToUpperInvariant();
                severity = "warning";
                alertType = "unauthorized_return";
                title = "Unauthorized Return Blocked";
                desc = string.IsNullOrEmpty(description)
                    ? $"RFID {uid} does not match the registered borrower."
                    : description;
                break;
            case "THEFT_ALERT":
            default:
                alertKey = "THEFT:" + (string.IsNullOrEmpty(toolId) ? "UNKNOWN" : toolId).ToUpperInvariant();
                severity = "critical";
                alertType = "theft";
                title = "Slot Theft Detected";
                desc = string.IsNullOrEmpty(description)
                    ? $"Unauthorized removal detected on {AlertService.SlotLabel(toolId)}."
                    : description;
                break;
        }

        var saved = await alerts.ReportAsync(alertKey, severity, alertType, title, desc, toolId, raw);
        try
        {
            await logs.WriteAsync(alertType, toolId ?? alertKey, title,
                ctx.Session.GetString("UserName") ?? "kiosk",
                ctx.Session.GetString("UserEmail"),
                desc);
        }
        catch { }

        return Results.Json(new
        {
            ok = true,
            id = saved.Id?.ToString(),
            alertKey = saved.AlertKey,
            repeatCount = saved.RepeatCount,
            status = saved.Status
        });
    }
    catch (Exception ex)
    {
        return Results.Json(new { ok = false, error = ex.Message }, statusCode: 500);
    }
});

// List alerts for Alert Desk (active + recent resolved)
app.MapGet("/api/alerts", async (HttpContext ctx, AlertService alerts) =>
{
    if (string.IsNullOrEmpty(ctx.Session.GetString("UserEmail")))
        return Results.Json(new { error = "Not logged in" }, statusCode: 401);
    try
    {
        var list = await alerts.GetRecentAsync(80);
        var activeCount = list.Count(a => string.Equals(a.Status, "active", StringComparison.OrdinalIgnoreCase));
        return Results.Json(new
        {
            ok = true,
            activeCount,
            alerts = list.Select(a => new
            {
                id = a.Id?.ToString(),
                alertKey = a.AlertKey,
                severity = a.Severity,
                alertType = a.AlertType,
                title = a.Title,
                description = a.Description,
                toolId = a.ToolId,
                slotName = a.SlotName,
                status = a.Status,
                repeatCount = a.RepeatCount,
                firstSeenAt = a.FirstSeenAt,
                lastSeenAt = a.LastSeenAt,
                resolvedAt = a.ResolvedAt,
                rawMessage = a.RawMessage
            })
        });
    }
    catch (Exception ex)
    {
        return Results.Json(new { ok = false, error = ex.Message }, statusCode: 500);
    }
});

app.MapGet("/api/alerts/active-count", async (HttpContext ctx, AlertService alerts) =>
{
    if (string.IsNullOrEmpty(ctx.Session.GetString("UserEmail")))
        return Results.Json(new { count = 0 });
    try
    {
        var n = await alerts.GetActiveCountAsync();
        return Results.Json(new { count = n });
    }
    catch { return Results.Json(new { count = 0 }); }
});

// Resolve one or all active alerts (after CLEAR_ALARM confirmed)
app.MapPost("/api/alerts/resolve", async (HttpContext ctx, AlertService alerts, ToolService tools) =>
{
    if (string.IsNullOrEmpty(ctx.Session.GetString("UserEmail")))
        return Results.Json(new { ok = false, error = "Not logged in" }, statusCode: 401);
    try
    {
        using var reader = new StreamReader(ctx.Request.Body);
        var body = await reader.ReadToEndAsync();
        using var doc = System.Text.Json.JsonDocument.Parse(string.IsNullOrWhiteSpace(body) ? "{}" : body);
        var root = doc.RootElement;
        string G(string k) => root.TryGetProperty(k, out var v) ? (v.GetString() ?? "") : "";
        var id = G("id");
        var key = G("alertKey");
        var userName = ctx.Session.GetString("UserName") ?? "Admin";
        var email = ctx.Session.GetString("UserEmail");

        // If resolving a restock alert, confirm restock on TD-001
        string? resolveKey = key;
        if (!string.IsNullOrWhiteSpace(id))
        {
            try
            {
                var list = await alerts.GetRecentAsync(80);
                var match = list.FirstOrDefault(a => a.Id.HasValue && a.Id.Value.ToString().Equals(id, StringComparison.OrdinalIgnoreCase));
                if (match != null) resolveKey = match.AlertKey;
            }
            catch { }
        }
        if (!string.IsNullOrWhiteSpace(resolveKey) &&
            resolveKey.Contains("RESTOCK", StringComparison.OrdinalIgnoreCase))
        {
            try
            {
                await tools.ConfirmRestockAsync("TD-001", userName, email);
            }
            catch { /* still resolve the alert */ }
        }

        if (!string.IsNullOrWhiteSpace(id))
            await alerts.ResolveByIdAsync(id);
        else
            await alerts.ResolveByKeyAsync(string.IsNullOrWhiteSpace(key) ? null : key);
        return Results.Json(new { ok = true });
    }
    catch (Exception ex)
    {
        return Results.Json(new { ok = false, error = ex.Message }, statusCode: 500);
    }
});

// Deprecated: TD-001 restock is Control Registry only (no Alert Desk incidents)
app.MapPost("/api/kiosk/request-restock", async (HttpContext ctx) =>
{
    if (string.IsNullOrEmpty(ctx.Session.GetString("UserEmail")))
        return Results.Json(new { ok = false, error = "Not logged in" }, statusCode: 401);
    return Results.Json(new
    {
        ok = false,
        error = "Restock TD-001 from Control Registry (admin). Alert Desk is for security incidents only."
    }, statusCode: 400);
});


// Get who borrowed a tool (card UID) — used for ARM_RETURN:uid
app.MapGet("/api/kiosk/tool-owner", async (HttpContext ctx, string? toolId, ToolService tools) =>
{
    if (string.IsNullOrEmpty(ctx.Session.GetString("UserEmail")))
        return Results.Json(new { error = "Not logged in" }, statusCode: 401);

    if (string.IsNullOrWhiteSpace(toolId))
        return Results.Json(new { error = "toolId required" }, statusCode: 400);

    var all = await tools.GetAllAsync();
    var tool = all.FirstOrDefault(x => x.Id.Equals(toolId, StringComparison.OrdinalIgnoreCase));
    if (tool == null)
        return Results.Json(new { error = "Tool not found" }, statusCode: 404);

    return Results.Json(new
    {
        toolId = tool.Id,
        status = tool.Status,
        loggedTo = tool.LoggedTo,
        borrowedCardUid = tool.BorrowedCardUid
    });
});

// Lightweight tool status snapshot for live DOM sync (no page reload)
app.MapGet("/api/kiosk/status", async (HttpContext ctx, ToolService tools) =>
{
    if (string.IsNullOrEmpty(ctx.Session.GetString("UserEmail")))
        return Results.Json(new { error = "Not logged in" }, statusCode: 401);

    try
    {
        var all = await tools.GetAllAsync();
        var payload = all.Select(t => new
        {
            id = t.Id,
            name = t.Name,
            status = t.Status,
            loggedTo = t.LoggedTo,
            borrowedCardUid = t.BorrowedCardUid,
            location = t.Location,
            needsHardwareRestockOpen = t.NeedsHardwareRestockOpen
        });
        var needsHw = all.Any(t => ToolService.IsConsumable(t.Id) && t.NeedsHardwareRestockOpen);
        return Results.Json(new { ok = true, tools = payload, needsHardwareRestockOpen = needsHw });
    }
    catch (Exception ex)
    {
        return Results.Json(new { ok = false, error = ex.Message }, statusCode: 500);
    }
});

// After ESP32 TX_SUCCESS:RESTOCK — clear hardware-open flag (DB already Available)
app.MapPost("/api/kiosk/hardware-restock-done", async (HttpContext ctx, ToolService tools) =>
{
    if (string.IsNullOrEmpty(ctx.Session.GetString("UserEmail")))
        return Results.Json(new { ok = false, error = "Not logged in" }, statusCode: 401);
    try
    {
        await tools.ClearHardwareRestockFlagAsync("TD-001");
        return Results.Json(new { ok = true, toolId = "TD-001", needsHardwareRestockOpen = false });
    }
    catch (Exception ex)
    {
        return Results.Json(new { ok = false, error = ex.Message }, statusCode: 500);
    }
});

var port = Environment.GetEnvironmentVariable("PORT");
if (!string.IsNullOrEmpty(port))
    app.Run($"http://0.0.0.0:{port}");
else
    app.Run("http://localhost:5000");
