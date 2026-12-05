using GrabLog.Models;
using GrabLog.Services;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.Mvc.RazorPages;

namespace GrabLog.Pages;

public class AlertsModel : PageModel
{
    private readonly ToolService _tools;
    private readonly AlertService _alerts;

    public AlertsModel(ToolService tools, AlertService alerts)
    {
        _tools = tools;
        _alerts = alerts;
    }

    public List<Tool> Overdue { get; set; } = new();
    public List<SecurityAlert> SecurityAlerts { get; set; } = new();
    public int ActiveAlertCount { get; set; }
    public bool IsAdmin { get; set; }
    public string UserName { get; set; } = "";
    public int OpId { get; set; }
    public string Initials { get; set; } = "—";
    public string? Error { get; set; }

    public async Task<IActionResult> OnGetAsync()
    {
        var email = HttpContext.Session.GetString("UserEmail");
        if (string.IsNullOrEmpty(email))
            return RedirectToPage("/Index");

        IsAdmin = HttpContext.Session.GetString("UserRole") == "admin";
        UserName = HttpContext.Session.GetString("UserName") ?? "User";
        OpId = Math.Abs(email.GetHashCode()) % 100000;
        Initials = string.Concat(UserName.Split(' ', StringSplitOptions.RemoveEmptyEntries).Take(2).Select(p => char.ToUpper(p[0])));

        try
        {
            Overdue = (await _tools.GetAllAsync()).Where(t => t.Status == "overdue").ToList();
            SecurityAlerts = await _alerts.GetRecentAsync(60);
            ActiveAlertCount = SecurityAlerts.Count(a =>
                string.Equals(a.Status, "active", StringComparison.OrdinalIgnoreCase));
        }
        catch (Exception ex)
        {
            Error = ex.Message;
        }
        return Page();
    }

    public async Task<IActionResult> OnPostReturnAsync(string id)
    {
        if (string.IsNullOrEmpty(HttpContext.Session.GetString("UserEmail")))
            return RedirectToPage("/Index");
        var name = HttpContext.Session.GetString("UserName") ?? "User";
        var email = HttpContext.Session.GetString("UserEmail");
        await _tools.ReturnAsync(id, name, email);
        return RedirectToPage();
    }

    public async Task<IActionResult> OnPostResolveAsync(string id)
    {
        if (string.IsNullOrEmpty(HttpContext.Session.GetString("UserEmail")))
            return RedirectToPage("/Index");

        var name = HttpContext.Session.GetString("UserName") ?? "Admin";
        var email = HttpContext.Session.GetString("UserEmail");

        // If this is a restock alert, confirm restock on TD-001 first
        try
        {
            var recent = await _alerts.GetRecentAsync(80);
            var match = recent.FirstOrDefault(a =>
                a.Id.HasValue && a.Id.Value.ToString().Equals(id, StringComparison.OrdinalIgnoreCase));
            if (match != null &&
                ((match.AlertKey ?? "").Contains("RESTOCK", StringComparison.OrdinalIgnoreCase) ||
                 string.Equals(match.AlertType, "restock", StringComparison.OrdinalIgnoreCase) ||
                 string.Equals(match.ToolId, "TD-001", StringComparison.OrdinalIgnoreCase) &&
                 (match.Title ?? "").Contains("Restock", StringComparison.OrdinalIgnoreCase)))
            {
                await _tools.ConfirmRestockAsync("TD-001", name, email);
            }
        }
        catch { /* still resolve alert */ }

        await _alerts.ResolveByIdAsync(id);
        return RedirectToPage();
    }

    public async Task<IActionResult> OnPostResolveAllAsync()
    {
        if (string.IsNullOrEmpty(HttpContext.Session.GetString("UserEmail")))
            return RedirectToPage("/Index");

        var name = HttpContext.Session.GetString("UserName") ?? "Admin";
        var email = HttpContext.Session.GetString("UserEmail");

        // Confirm any pending restock when clearing all
        try
        {
            var active = await _alerts.GetActiveAsync();
            if (active.Any(a =>
                    (a.AlertKey ?? "").Contains("RESTOCK", StringComparison.OrdinalIgnoreCase) ||
                    string.Equals(a.AlertType, "restock", StringComparison.OrdinalIgnoreCase)))
            {
                await _tools.ConfirmRestockAsync("TD-001", name, email);
            }
        }
        catch { }

        await _alerts.ResolveByKeyAsync(null);
        return RedirectToPage();
    }
}
