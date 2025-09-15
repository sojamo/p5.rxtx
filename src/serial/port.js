import { handleIncomingData } from "./data";
import { updateState } from "../utils/processing";

/**
 * Retrieves all available serial ports that the user has
 * previously granted permission to access.
 *
 * This function utilizes the Web Serial API to list serial
 * ports that are currently available and for which the browser
 * has retained user permissions. If the Web Serial API is not
 * supported by the browser, an error is thrown.
 *
 * @async
 * @function getAvailablePorts
 * @throws {Error} If the Web Serial API is not supported by the browser.
 * @returns {Promise<SerialPort[]>} A promise that resolves to an array
 *                                  of `SerialPort` objects representing
 *                                  the available serial ports.
 */
export const getAvailablePorts = async () => {
  if (!("serial" in navigator)) {
    throw new Error("Web Serial API not supported.");
  }
  return await navigator.serial.getPorts();
};

/**
 * Attempts to reconnect to all previously granted serial ports.
 *
 * This function retrieves a list of previously granted serial ports using
 * `getAvailablePorts`, then iterates over each port to establish a connection
 * by calling `connectToPort`. The state (`theState`) is updated during each
 * connection attempt.
 *
 * @async
 * @param {Object} theState - The application state object used to manage
 *                            connections and serial port details.
 */
export const reconnectToPreviouslyGrantedPorts = async (theState) => {
  const ports = await getAvailablePorts();
  console.log("trying to reconnect to previous port(s)", ports);

  for (const port of ports) {
    const connected = await connectToPort(port, theState);
  }
};

/**
 * Checks and establishes a connection to a serial port for the given state.
 *
 * This function initializes the `readBuffer` in the provided state and attempts
 * to retrieve available serial ports. If no ports are available, it prompts
 * the user to select a port. Otherwise, it selects the first available port.
 * Once a port is identified, the function attempts to connect to it.
 *
 * @async
 * @function checkPortConnectionFor
 * @param {Object} theState - The application state object. It should contain
 *                            the required properties for managing the serial
 *                            connection and the read buffer.
 * @returns {Promise<boolean>} - Resolves to `true` if the connection is
 *                               successfully established; otherwise, `false`.
 */
export const checkPortConnectionFor = async (theState) => {
  theState.readBuffer = "";

  // Get available ports
  const ports = await getAvailablePorts();

  let port;
  if (ports.length === 0) {
    // Select a port if none are available
    port = await selectPort();
  } else {
    // Select the first port available from the ports list
    port = ports.length > 0 ? ports[0] : null;
  }
  return await connectToPort(port, theState);
};

/**
 * Prompts the user to select a serial port using the Web Serial API.
 *
 * This function uses `navigator.serial.requestPort()` to request a serial
 * port from the user. If the user selects a port, the function resolves with
 * the selected port. If an error occurs or the user cancels the selection, the
 * function logs the error and explicitly returns `undefined`.
 *
 * @returns {Promise<SerialPort | undefined>} A promise that resolves with the
 * selected `SerialPort` object if successful, or `undefined` if an error
 * occurs or no port is selected.
 */
const selectPort = async () => {
  try {
    // Request a port from the user
    const port = await navigator.serial.requestPort();
    return port; // Return the selected port
  } catch (err) {
    console.log("Error selecting port:", err);
    return undefined; // Explicitly return undefined on error
  }
};

/**
 * Asynchronously connects to a given serial port and updates the state object.
 *
 * This function opens the specified serial port with the baud rate provided in
 * the state object. It sets up the necessary streams for reading and writing
 * data, stores the connection details, and initiates data reading from the port.
 * If the connection is successful, the state is updated accordingly.
 *
 * @async
 * @function connectToPort
 * @param {SerialPort} thePort - The serial port to connect to.
 * @param {Object} theState - The state object containing configuration and
 *                            where connection details will be stored.
 * @returns {Promise<boolean>} - Resolves to `true` if connection is successful,
 *                               otherwise `false`.
 *
 * @throws Will throw an error if the connection fails.
 */
const connectToPort = async (thePort, theState) => {
  if (!thePort) {
    console.log("No port provided.");
    return false;
  }

  try {
    // Open the port with the given baud rate
    await thePort.open({ baudRate: theState.baudRate });

    // Set up text decoding for the readable stream
    const decoder = new TextDecoderStream();
    const inputDone = thePort.readable.pipeTo(decoder.writable);

    // Retrieve reader and writer
    const reader = decoder.readable.getReader();
    const writer = thePort.writable.getWriter();

    // Store the connected port and streams
    theState.connectedPorts.push({ thePort, reader, writer });

    // Log successful connection
    console.log("Serial communication established with", thePort.getInfo());

    // Update the state
    updateState(theState, {
      connected: true,
      port: thePort,
      reader,
      writer,
      io: true, // @TODO: Decide if io is redundant
    });
    
  } catch (err) {
    console.log("Error connecting to port:", err);

    cleanupResources(thePort, theState).then(() =>
      console.log("Resources cleaned up.")
    ).catch(console.error);

    updateState(theState, {
      connected: false,
      port: thePort,
      reader: null,
      writer: null,
      io: false, // @TODO: Decide if io is redundant
    });
    throw new Error("Failed to connect");
  }

  await readFromPort(theState);
  return false;
};

/**
 * Reads data from the connected serial port in an asynchronous loop.
 *
 * Continuously reads incoming data from the port while the connection
 * remains active (`theState.connected`). Passes the data to a handler
 * function for processing. If an error occurs during reading, logs
 * the error and throws it for upstream handling. Ensures resources
 * like the reader and port are cleaned up when the reading stops or
 * an error occurs.
 *
 * @param {Object} theState - The application state object containing:
 *  - `connected` (boolean): Whether the port is connected.
 *  - `reader` (ReadableStreamDefaultReader): The port's reader for incoming data.
 *  - `port` (SerialPort): The connected serial port.
 *
 * @throws {Error} Re-throws any error encountered during reading.
 */
const readFromPort = async (theState) => {
  try {
    while (theState.connected) {
      const { value, done } = await theState.reader.read();
      if (done) break;
      if (value) handleIncomingData(value, theState);
    }
  } catch (err) {
    // Check if error is due to port being forgotten or disconnected
    if (err.message.includes("device has been lost") ||
        err.message.includes("NetworkError") ||
        !theState.connected) {
      console.log("Port disconnected during read operation");
    } else {
      console.log("Error during read:", err);
      throw err;
    }
  } finally {
    cleanupResources(theState.port, theState).then(() =>
      console.log("Resources cleaned up.")
    ).catch(console.error);
  }
};

/**
 * Cleans up serial port resources by canceling and releasing reader
 * and writer locks. Ensures proper closure of streams to prevent
 * resource leaks.
 *
 * @param {SerialPort} thePort - The serial port to be cleaned up (optional).
 * @param {Object} theState - The application state containing reader and writer.
 * @returns {Promise<void>} Resolves when cleanup is complete.
 */
const cleanupResources = async (thePort, theState) => {
  // @TODO cleanup theState

  try {
    if (theState.reader) {
      await theState.reader.cancel();
      theState.reader.releaseLock();
      theState.reader = null;
    }
    if (theState.writer) {
      await theState.writer.close();
      theState.writer.releaseLock();
      theState.writer = null;
    }
  } catch (err) {
    console.log("Error during cleanup:", err);
  }
};

/**
 * Forgets (revokes access to) a specific serial port using the Web Serial API.
 *
 * This function uses the SerialPort.forget() method to revoke the browser's
 * permission to access the specified port. After forgetting a port, it will
 * no longer appear in the list returned by navigator.serial.getPorts(), and
 * the user will need to grant permission again to reconnect to it.
 *
 * @param {SerialPort} thePort - The serial port to forget.
 * @param {Object} theState - The application state object to update.
 * @returns {Promise<boolean>} - Resolves to `true` if the port was successfully
 *                               forgotten; otherwise, `false`.
 */
export const forgetPort = async (thePort, theState) => {
  if (!thePort) {
    console.log("No port provided to forget.");
    return false;
  }

  try {
    // Disconnect first to stop reading loop
    theState.connected = false;

    // Cancel the reader to stop the reading loop immediately
    if (theState.reader) {
      try {
        await theState.reader.cancel();
      } catch (err) {
        // Reader may already be cancelled
      }
    }

    // Wait for reading to stop and cleanup to complete
    await new Promise(resolve => setTimeout(resolve, 300));

    // Remove from connected ports array
    if (theState.connectedPorts) {
      theState.connectedPorts = theState.connectedPorts.filter(
        connectedPort => connectedPort.thePort !== thePort
      );
    }

    // Update state to reflect disconnection
    updateState(theState, {
      connected: false,
      port: null,
      reader: null,
      writer: null,
      io: false,
    });

    // Close the port properly before forgetting it
    try {
      if (thePort.readable || thePort.writable) {
        await thePort.close();
      }
    } catch (err) {
      // Port may already be closed, ignore error
    }

    // Forget the port using Web Serial API
    await thePort.forget();

    console.log("Port forgotten successfully:", thePort.getInfo());
    return true;
  } catch (err) {
    console.log("Error forgetting port:", err);
    return false;
  }
};

/**
 * Forgets (revokes access to) all previously granted serial ports.
 *
 * This function retrieves all available ports and attempts to forget each one.
 * It cleans up all connections and resets the application state. After calling
 * this function, the user will need to grant permission again to connect to
 * any serial port.
 *
 * @param {Object} theState - The application state object to update.
 * @returns {Promise<Object>} - Resolves to an object with:
 *   - success: boolean indicating if all ports were forgotten
 *   - forgotten: number of ports successfully forgotten
 *   - failed: number of ports that failed to be forgotten
 */
export const forgetAllPorts = async (theState) => {
  let forgotten = 0;
  let failed = 0;

  try {
    const ports = await getAvailablePorts();
    console.log(`Attempting to forget ${ports.length} port(s)`);

    for (const port of ports) {
      const success = await forgetPort(port, theState);
      if (success) {
        forgotten++;
      } else {
        failed++;
      }
    }

    // Clear the connected ports array completely
    theState.connectedPorts = [];

    console.log(`Port forget operation completed. Forgotten: ${forgotten}, Failed: ${failed}`);

    return {
      success: failed === 0,
      forgotten,
      failed
    };
  } catch (err) {
    console.log("Error forgetting all ports:", err);
    return {
      success: false,
      forgotten,
      failed: failed + 1
    };
  }
};
