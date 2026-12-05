using GrabLog.Models;

namespace GrabLog.Services;

public class AlertService
{
    private readonly SupabaseClient _db;

    public AlertService(SupabaseClient db) => _db = db;

    private static readonly Dictionary<string, string> SlotNames = new(StringComparer.OrdinalIgnoreCase)
    {
        ["TD-001"] = "Slot 1 — Consumables",
        ["TD-002"] = "Slot 2 — Screwdriver",
        ["TD-003"] = "Slot 3 — Hammer",
        ["MAIN_DOOR"] = "Main Kiosk Door"
    };

    public static string SlotLabel(string? toolId)
    {
        if (string.IsNullOrWhiteSpace(toolId)) return "Unknown";
        var id = toolId.Trim().ToUpperInvariant();
        return SlotNames.TryGetValue(id, out var n) ? n : id;
    }

    public async Task<List<SecurityAlert>> GetRecentAsync(int limit = 100)
    {
        return await _db.GetAsync<SecurityAlert>("security_alerts",
            $"select=*&order=last_seen_at.desc&limit={limit}");
    }

    public async Task<List<SecurityAlert>> GetActiveAsync()
    {
        return await _db.GetAsync<SecurityAlert>("security_alerts",
            "select=*&status=eq.active&order=last_seen_at.desc");
    }

    public async Task<int> GetActiveCountAsync()
    {
        try
        {
            var list = await GetActiveAsync();
            return list.Count;
        }
        catch { return 0; }
    }

    /// <summary>
    /// Upsert-style: if an active alert with the same alert_key exists, bump last_seen + repeat_count.
    /// Otherwise insert a new active row. Returns the alert.
    /// </summary>
    public async Task<SecurityAlert> ReportAsync(
        string alertKey,
        string severity,
        string alertType,
        string title,
        string description,
        string? toolId,
        string? rawMessage)
    {
        alertKey = (alertKey ?? "").Trim().ToUpperInvariant();
        if (string.IsNullOrEmpty(alertKey)) alertKey = "UNKNOWN";

        var now = DateTime.UtcNow.ToString("o");
        var slot = SlotLabel(toolId ?? (alertKey.Contains("MAIN") ? "MAIN_DOOR" : toolId));

        try
        {
            var existing = await _db.GetAsync<SecurityAlert>("security_alerts",
                $"select=*&alert_key=eq.{Uri.EscapeDataString(alertKey)}&status=eq.active&order=last_seen_at.desc&limit=1");

            if (existing.Count > 0 && existing[0].Id.HasValue)
            {
                var e = existing[0];
                var nextCount = Math.Max(1, e.RepeatCount) + 1;
                await _db.PatchAsync("security_alerts", $"id=eq.{e.Id}", new
                {
                    last_seen_at = now,
                    repeat_count = nextCount,
                    description = string.IsNullOrWhiteSpace(description) ? e.Description : description,
                    raw_message = rawMessage ?? e.RawMessage
                });
                e.LastSeenAt = DateTime.UtcNow;
                e.RepeatCount = nextCount;
                if (!string.IsNullOrWhiteSpace(description)) e.Description = description;
                return e;
            }
        }
        catch { /* fall through to insert */ }

        var created = await _db.PostAsync<SecurityAlert>("security_alerts", new
        {
            alert_key = alertKey,
            severity = severity ?? "critical",
            alert_type = alertType ?? "theft",
            title,
            description = description ?? "",
            tool_id = toolId,
            slot_name = slot,
            status = "active",
            repeat_count = 1,
            first_seen_at = now,
            last_seen_at = now,
            raw_message = rawMessage
        });

        return created.FirstOrDefault() ?? new SecurityAlert
        {
            AlertKey = alertKey,
            Severity = severity,
            AlertType = alertType,
            Title = title,
            Description = description ?? "",
            ToolId = toolId,
            SlotName = slot,
            Status = "active",
            RepeatCount = 1
        };
    }

    public async Task ResolveByKeyAsync(string? alertKey)
    {
        var now = DateTime.UtcNow.ToString("o");
        if (!string.IsNullOrWhiteSpace(alertKey))
        {
            var key = alertKey.Trim().ToUpperInvariant();
            var active = await _db.GetAsync<SecurityAlert>("security_alerts",
                $"select=id&alert_key=eq.{Uri.EscapeDataString(key)}&status=eq.active");
            foreach (var a in active)
            {
                if (!a.Id.HasValue) continue;
                await _db.PatchAsync("security_alerts", $"id=eq.{a.Id}", new
                {
                    status = "resolved",
                    resolved_at = now
                });
            }
            return;
        }

        // Resolve all active critical/warning alerts
        var all = await GetActiveAsync();
        foreach (var a in all)
        {
            if (!a.Id.HasValue) continue;
            await _db.PatchAsync("security_alerts", $"id=eq.{a.Id}", new
            {
                status = "resolved",
                resolved_at = now
            });
        }
    }

    public async Task ResolveByIdAsync(string id)
    {
        if (string.IsNullOrWhiteSpace(id)) return;
        await _db.PatchAsync("security_alerts", $"id=eq.{Uri.EscapeDataString(id)}", new
        {
            status = "resolved",
            resolved_at = DateTime.UtcNow.ToString("o")
        });
    }
}
