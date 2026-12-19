/**
 * A Raycast command in miniature: start a command queue, then exit the moment
 * it resolves, the way an unloaded command does. The queue must not notice.
 *
 * argv[2]: JSON `StartCommandQueueOptions`. Prints the result, then exits.
 */
import { startCommandQueue } from "../../dist/queue.js";

const result = await startCommandQueue(JSON.parse(process.argv[2]));
process.stdout.write(JSON.stringify(result));
process.exit(0);
