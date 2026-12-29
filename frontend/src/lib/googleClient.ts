/** The client in the file Google offers when one is made, or what is wrong with that file. */
export function googleClientFrom(text: string): { client_id: string; client_secret: string } | { problem: string } {
  try {
    const file = JSON.parse(text);
    const found = file.web ?? file.installed;
    if (found?.client_id && found?.client_secret) return { client_id: String(found.client_id), client_secret: String(found.client_secret) };
  } catch {
    // Not JSON: said below.
  }
  return { problem: "That isn't the file for a client. In Google Auth Platform, open Clients, choose yours and download its JSON file." };
}
