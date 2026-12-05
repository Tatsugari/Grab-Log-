using System.Text.Json.Serialization;

namespace GrabLog.Models;
public class Tool {
  public string Id { get; set; } = "";
  public string Name { get; set; } = "";
  public string Icon { get; set; } = "🔧";
  public string Status { get; set; } = "available";
  public string Location { get; set; } = "";
  [JsonPropertyName("logged_to")]
  public string? LoggedTo { get; set; }
  [JsonPropertyName("borrowed_at")]
  public DateTime? BorrowedAt { get; set; }
  [JsonPropertyName("borrowed_card_uid")]
  public string? BorrowedCardUid { get; set; }
  /// <summary>Consumable stock for TD-001: 1 = can borrow, 0 = empty (restock in Control Registry).</summary>
  [JsonPropertyName("stock")]
  public int Stock { get; set; } = 1;
  /// <summary>
  /// When true, Kiosk should send RESTOCK\n to ESP32 on next serial connect
  /// (set by Control Registry Restock; cleared after TX_SUCCESS:RESTOCK).
  /// </summary>
  [JsonPropertyName("needs_hardware_restock_open")]
  public bool NeedsHardwareRestockOpen { get; set; }
}
