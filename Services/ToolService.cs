using GrabLog.Models;

namespace GrabLog.Services;

public class ToolService
{
    private readonly SupabaseClient _db;
    private readonly LogService _logs;
    private readonly NotificationService _notifs;
    public static readonly TimeSpan OverdueAfter = TimeSpan.FromHours(9);

    /// <summary>Slot 1 (TD-001) is consumable: borrow-only, never stays "inuse", never overdue.</summary>
    public static bool IsConsumable(string? id)
    {
        if (string.IsNullOrWhiteSpace(id)) return false;
        var s = id.Trim().ToUpperInvariant();
        return s is "TD-001" or "1" or "SLOT1";
    }

    public static bool IsReturnableTool(string? id) => !IsConsumable(id);

    public ToolService(SupabaseClient db, LogService logs, NotificationService notifs)
    {
        _db = db;
        _logs = logs;
        _notifs = notifs;
    }

    public async Task<List<Tool>> GetAllAsync()
    {
        var tools = await _db.GetAsync<Tool>("tools", "select=*&order=id.asc");
        // Overdue only evaluated during Philippines 8:00 AM – 7:00 PM
        var phNow = PhTime.Now;
        var inBusinessHours = phNow.Hour >= 8 && phNow.Hour < 19;

        foreach (var t in tools)
        {
            if (IsConsumable(t.Id)) continue; // consumables never overdue
            if (t.Status != "inuse" || !t.BorrowedAt.HasValue) continue;
            if (!inBusinessHours) continue; // outside 8AM–7PM PHT: do not flag overdue

            var elapsed = DateTime.UtcNow - t.BorrowedAt.Value.ToUniversalTime();
            if (elapsed < OverdueAfter) continue;

            t.Status = "overdue";
            try
            {
                await _db.PatchAsync("tools", $"id=eq.{Uri.EscapeDataString(t.Id)}", new { status = "overdue" });
                await _logs.WriteAsync("overdue", t.Id, t.Name, t.LoggedTo ?? "system", null,
                    $"Auto-marked overdue after {OverdueAfter.TotalHours:0}h (PHT business hours)");
                await _notifs.NotifyAsync("overdue",
                    $"Overdue: {t.Name}",
                    $"{t.Name} ({t.Id}) is overdue — logged to {t.LoggedTo ?? "unknown"}. Past 9h within 8AM–7PM PHT.",
                    t.Id, t.LoggedTo, "all");
            }
            catch { }
        }
        return tools;
    }

    public async Task<List<Tool>> FilterAsync(string f)
    {
        var all = await GetAllAsync();
        return f switch
        {
            "available" => all.Where(t => t.Status == "available").ToList(),
            "inuse" => all.Where(t => t.Status is "inuse" or "needsrestock" or "restockrequested").ToList(),
            "overdue" => all.Where(t => t.Status == "overdue").ToList(),
            "disposed" => all.Where(t => t.Status == "disposed").ToList(),
            _ => all
        };
    }

    public async Task BorrowAsync(string id, string op, string? email = null, string? cardUid = null)
    {
        if (IsConsumable(id))
        {
            await DispenseConsumableAsync(id, op, email, cardUid);
            return;
        }
        var tools = await _db.GetAsync<Tool>("tools", $"select=*&id=eq.{Uri.EscapeDataString(id)}");
        var t = tools.FirstOrDefault();
        // Full name from RFID (not first word only)
        var who = string.IsNullOrWhiteSpace(op) ? "Unknown" : op.Trim();
        var now = DateTime.UtcNow;
        // Always store physical RFID hex UID (uppercased, no separators) — never a numeric DB user id
        string? normCard = null;
        if (!string.IsNullOrWhiteSpace(cardUid))
        {
            var c = cardUid.Trim().ToUpperInvariant().Replace(":", "").Replace(" ", "").Replace("-", "");
            // Guard: ignore values that look like short numeric internal IDs (e.g. "1")
            if (!(c.Length <= 2 && c.All(char.IsDigit)))
                normCard = c;
        }
        await _db.PatchAsync("tools", $"id=eq.{Uri.EscapeDataString(id)}", new
        {
            status = "inuse",
            logged_to = who,
            borrowed_at = now.ToString("o"),
            borrowed_card_uid = normCard
        });
        var name = t?.Name ?? id;
        var detail = string.IsNullOrEmpty(normCard)
            ? $"Borrowed at {PhTime.Stamp(now)}"
            : $"RFID {normCard} · {who} · Borrowed at {PhTime.Stamp(now)}";
        await _logs.WriteAsync("borrow", id, name, who, email, detail);
        await _notifs.NotifyAsync("borrow",
            $"📦 Borrowed: {name}",
            $"{who} borrowed {name} ({id}) at {PhTime.TimeOnly(now)}. Due within 9 hours.",
            id, who, "all");
    }


    /// <summary>
    /// Consumable dispense: mark NeedsRestock (empty), log "Borrowed (Consumables)".
    /// Never treat as inuse / overdue.
    /// </summary>
    public async Task DispenseConsumableAsync(string id, string op, string? email = null, string? cardUid = null)
    {
        var tools = await _db.GetAsync<Tool>("tools", $"select=*&id=eq.{Uri.EscapeDataString(id)}");
        var t = tools.FirstOrDefault();
        var who = string.IsNullOrWhiteSpace(op) ? "Unknown" : op.Trim();
        var now = DateTime.UtcNow;
        string? normCard = null;
        if (!string.IsNullOrWhiteSpace(cardUid))
        {
            var c = cardUid.Trim().ToUpperInvariant().Replace(":", "").Replace(" ", "").Replace("-", "");
            if (!(c.Length <= 2 && c.All(char.IsDigit)))
                normCard = c;
        }
        // stock = 0 — not a borrowed tool, not overdue, not an Alert Desk incident
        await _db.PatchAsync("tools", $"id=eq.{Uri.EscapeDataString(id)}", new
        {
            status = "needsrestock",
            stock = 0,
            logged_to = who,
            borrowed_at = (string?)null,
            borrowed_card_uid = (string?)null
        });
        var name = string.IsNullOrWhiteSpace(t?.Name) || t!.Name == "Pliers" ? "Consumables" : t.Name;
        var detail = string.IsNullOrEmpty(normCard)
            ? $"Borrowed (Consumables) at {PhTime.Stamp(now)}"
            : $"RFID {normCard} · {who} · Borrowed (Consumables) at {PhTime.Stamp(now)}";
        await _logs.WriteAsync("borrow_consumable", id, name, who, email, detail);
        await _notifs.NotifyAsync("borrow",
            $"📦 Dispensed: {name}",
            $"{who} took consumable from {name} ({id}) at {PhTime.TimeOnly(now)}. Stock=0 — restock in Control Registry.",
            id, who, "all");
    }

    /// <summary>
    /// Control Registry: Restock Consumables → stock=1, Available.
    /// Sets NeedsHardwareRestockOpen so kiosk sends RESTOCK\n when serial is connected.
    /// Does NOT create Alert Desk incidents.
    /// </summary>
    public async Task ConfirmRestockAsync(string id, string? userName = null, string? email = null)
    {
        if (!IsConsumable(id))
            throw new InvalidOperationException("Restock is only for Slot 1 (Consumables).");

        var tools = await _db.GetAsync<Tool>("tools", $"select=*&id=eq.{Uri.EscapeDataString(id)}");
        var t = tools.FirstOrDefault();
        var who = string.IsNullOrWhiteSpace(userName) ? "Admin" : userName.Trim();

        await _db.PatchAsync("tools", $"id=eq.{Uri.EscapeDataString(id)}", new
        {
            status = "available",
            stock = 1,
            logged_to = (string?)null,
            borrowed_at = (string?)null,
            borrowed_card_uid = (string?)null,
            needs_hardware_restock_open = true
        });

        var name = string.IsNullOrWhiteSpace(t?.Name) || t!.Name == "Pliers" ? "Consumables" : t.Name;
        await _logs.WriteAsync("restock", id, name, who, email,
            $"Restocked in Control Registry by {who} at {PhTime.Stamp()} — stock=1");
        await _notifs.NotifyAsync("restock",
            $"✅ Restocked: {name}",
            $"{who} restocked Slot 1 (Consumables / {id}) in Control Registry. Stock=1.",
            id, who, "all");
    }

    /// <summary>Deprecated: restock is done in Control Registry only (no Alert Desk).</summary>
    public Task RequestRestockAsync(string id, string? userName = null, string? email = null)
    {
        throw new InvalidOperationException(
            "Restock TD-001 from Control Registry (admin). Alert Desk is for security incidents only.");
    }

    /// <summary>Clear NeedsHardwareRestockOpen after ESP32 reports TX_SUCCESS:RESTOCK.</summary>
    public async Task ClearHardwareRestockFlagAsync(string id)
    {
        if (!IsConsumable(id)) return;
        await _db.PatchAsync("tools", $"id=eq.{Uri.EscapeDataString(id)}", new
        {
            needs_hardware_restock_open = false
        });
    }

    public async Task<bool> GetNeedsHardwareRestockOpenAsync(string id = "TD-001")
    {
        var tools = await _db.GetAsync<Tool>("tools", $"select=id,status,needs_hardware_restock_open&id=eq.{Uri.EscapeDataString(id)}");
        var t = tools.FirstOrDefault();
        return t?.NeedsHardwareRestockOpen == true;
    }

    public async Task ReturnAsync(string id, string? userName = null, string? email = null, string? cardUid = null)
    {
        if (IsConsumable(id))
            throw new InvalidOperationException("Slot 1 (Consumables) is one-time-use only — no return needed.");
        var tools = await _db.GetAsync<Tool>("tools", $"select=*&id=eq.{Uri.EscapeDataString(id)}");
        var t = tools.FirstOrDefault();
        await _db.PatchAsync("tools", $"id=eq.{Uri.EscapeDataString(id)}", new
        {
            status = "available",
            logged_to = (string?)null,
            borrowed_at = (string?)null,
            borrowed_card_uid = (string?)null
        });
        var who = string.IsNullOrWhiteSpace(userName) ? (t?.LoggedTo ?? "unknown") : userName.Trim();
        var name = t?.Name ?? id;
        string? normCard = null;
        if (!string.IsNullOrWhiteSpace(cardUid))
        {
            var c = cardUid.Trim().ToUpperInvariant().Replace(":", "").Replace(" ", "").Replace("-", "");
            if (!(c.Length <= 2 && c.All(char.IsDigit)))
                normCard = c;
        }
        var detail = string.IsNullOrEmpty(normCard)
            ? $"Returned at {PhTime.Stamp()}"
            : $"RFID {normCard} · {who} · Returned at {PhTime.Stamp()}";
        await _logs.WriteAsync("return", id, name, who, email, detail);
        await _notifs.NotifyAsync("return",
            $"✅ Returned: {name}",
            $"{who} returned {name} ({id}) at {PhTime.TimeOnly()}.",
            id, who, "all");
    }

    public async Task DisposeAsync(string id, string? userName = null, string? email = null)
    {
        var tools = await _db.GetAsync<Tool>("tools", $"select=*&id=eq.{Uri.EscapeDataString(id)}");
        var t = tools.FirstOrDefault();
        await _db.PatchAsync("tools", $"id=eq.{Uri.EscapeDataString(id)}", new
        {
            status = "disposed",
            location = "Disposal Bin",
            logged_to = (string?)null,
            borrowed_at = (string?)null
        });
        var name = t?.Name ?? id;
        await _logs.WriteAsync("dispose", id, name, userName ?? "admin", email,
            $"Disposed at {PhTime.Stamp()}");
        await _notifs.NotifyAsync("dispose",
            $"🗑️ Disposed: {name}",
            $"{userName ?? "admin"} disposed {name} ({id}).",
            id, userName, "admin");
    }

    public async Task RestoreAsync(string id, string location = "Locker A-00", string? userName = null, string? email = null)
    {
        var tools = await _db.GetAsync<Tool>("tools", $"select=*&id=eq.{Uri.EscapeDataString(id)}");
        var t = tools.FirstOrDefault();
        await _db.PatchAsync("tools", $"id=eq.{Uri.EscapeDataString(id)}", new
        {
            status = "available",
            location,
            logged_to = (string?)null,
            borrowed_at = (string?)null
        });
        var name = t?.Name ?? id;
        await _logs.WriteAsync("restore", id, name, userName ?? "admin", email,
            $"Restored at {PhTime.Stamp()}");
        await _notifs.NotifyAsync("restore",
            $"♻️ Restored: {name}",
            $"{userName ?? "admin"} restored {name} ({id}) to available.",
            id, userName, "admin");
    }

    public static double HoursUntilOverdue(Tool t)
    {
        if (t.BorrowedAt == null) return 9;
        var elapsed = DateTime.UtcNow - t.BorrowedAt.Value.ToUniversalTime();
        return (OverdueAfter - elapsed).TotalHours;
    }
}
