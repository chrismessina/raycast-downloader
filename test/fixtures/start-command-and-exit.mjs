/**
 * A Raycast command in miniature: start a detached command, then exit at once,
 * the way an unloaded command does. The download must not notice.
 *
 * argv[2]: JSON `StartCommandOptions`. Prints the ticket, then exits.
 */
import { startCommand } from "../../dist/command.js";

const ticket = await startCommand(JSON.parse(process.argv[2]));
process.stdout.write(JSON.stringify(ticket));
process.exit(0);
