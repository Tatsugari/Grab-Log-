using System.Text.Json.Serialization;

namespace GrabLog.Models;

public class SecurityAlert
{
    public Guid? Id { get; set; }

    /// <summary>Unique key for dedup, e.g. THEFT:TD-001 or MAIN_DOOR or RETURN_WEIGHT:TD-002</summary>
    [JsonPropertyName("alert_key")]
    public string AlertKey { get; set; } = "";

    /// <summary>critical | warning | info</summary>
    public string Severity { get; set; } = "critical";

    /// <summary>theft | weight_mismatch | return_weight_mismatch | main_door | unauthorized_return | overdue</summary>
    [JsonPropertyName("alert_type")]
    public string AlertType { get; set; } = "";

    public string Title { get; set; } = "";
    public string Description { get; set; } = "";

    [JsonPropertyName("tool_id")]
    public string? ToolId { get; set; }

    [JsonPropertyName("slot_name")]
    public string? SlotName { get; set; }

    /// <summary>active | resolved</summary>
    public string Status { get; set; } = "active";

    [JsonPropertyName("repeat_count")]
    public int RepeatCount { get; set; } = 1;

    [JsonPropertyName("first_seen_at")]
    public DateTime? FirstSeenAt { get; set; }

    [JsonPropertyName("last_seen_at")]
    public DateTime? LastSeenAt { get; set; }

    [JsonPropertyName("resolved_at")]
    public DateTime? ResolvedAt { get; set; }

    [JsonPropertyName("raw_message")]
    public string? RawMessage { get; set; }
}
