// A serial host for tests (src/serial/port.ts SerialHost): what a browser's navigator.serial is to the kernel, with
// ports that are loopback plugs. What is written to a port is read back from it; DTR is wired to DSR and DCD, RTS
// to CTS. A port can be slow, held (it takes no more, as flow control would), busy (another program has it),
// unplugged and plugged in again, lost before the host says so, and can raise a break or a line error. Tests only: nothing of the product loads it.
//
// createFakeSerial() refers to nothing outside itself, so that a browser test can put its source in front of the
// kernel worker's script (tests/e2e/steps/97-serial.mjs); Node's tests import it (tests/integration/serial.test.ts).

/**
 * @typedef {object} FakePortOptions
 * @property {number} [usbVendorId]
 * @property {number} [usbProductId]
 * @property {string} [bluetoothServiceClassId]
 * @property {number | 'baud'} [rate] Bytes a second the port takes (default: as fast as they come); 'baud': as a wire
 *   at the speed it was opened with, a tenth of it (8N1).
 * @property {boolean} [loopback] Whether what is written is read back (default true).
 */

export function createFakeSerial() {
  /** @type {Record<string, Set<(ev: { target: unknown }) => void>>} */
  const listeners = { connect: new Set(), disconnect: new Set() };
  /** Granted ports, plugged in or not. */
  const ports = [];
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const fail = (message, name) => new DOMException(message, name);

  class FakePort {
    /** @param {FakePortOptions} options */
    constructor(options) {
      this.identity = {};
      for (const key of ['usbVendorId', 'usbProductId', 'bluetoothServiceClassId']) if (options[key] !== undefined) this.identity[key] = options[key];
      this.rate = options.rate ?? 0;
      this.loopback = options.loopback ?? true;
      this.plugged = true;
      /** open() fails as a port another program has. */
      this.busy = false;
      /** Writes wait until release(): as a device that holds its CTS down. */
      this.held = false;
      this.isOpen = false;
      /** Every open()'s options, and every setSignals() with when it took effect (performance.now()). */
      this.opened = [];
      this.signalLog = [];
      this.closes = 0;
      this.signals = { dataTerminalReady: false, requestToSend: false, break: false };
      /** Bytes written to the port so far. */
      this.written = 0;
      /** Called with each chunk the port took (the device's side of the wire). */
      this.onData = null;
      this._readable = null;
      this._writable = null;
      this._controller = null;
      this._room = null;
      this._release = null;
      this._lost = false;
    }

    getInfo() {
      return { ...this.identity };
    }

    async open(options) {
      if (this.isOpen) throw fail('The port is already open.', 'InvalidStateError');
      await sleep(1);
      if (!this.plugged || this.busy) throw fail('Failed to open serial port.', 'NetworkError');
      if (!(options && options.baudRate > 0)) throw new TypeError('baudRate is required and must be positive');
      this.isOpen = true;
      this._lost = false;
      this.opened.push({ ...options });
      this._readable = null;
      this._writable = null;
    }

    async close() {
      if (!this.isOpen) throw fail('The port is already closed.', 'InvalidStateError');
      if (this._readable?.locked || this._writable?.locked) throw new TypeError('Cannot close a port whose streams are locked');
      this.isOpen = false;
      this.closes++;
      this._end();
      this.signals = { dataTerminalReady: false, requestToSend: false, break: false };
    }

    get readable() {
      if (!this.isOpen || !this.plugged || this._lost) return null;
      if (!this._readable) {
        const port = this;
        this._readable = new ReadableStream(
          {
            start(controller) {
              port._controller = controller;
            },
            pull() {
              port._wake();
            },
            cancel() {
              port._readable = null;
              port._controller = null;
              port._wake();
            },
          },
          { highWaterMark: 4096, size: (chunk) => chunk.byteLength },
        );
      }
      return this._readable;
    }

    get writable() {
      if (!this.isOpen || !this.plugged) return null;
      if (!this._writable) {
        const port = this;
        this._writable = new WritableStream(
          {
            async write(chunk, controller) {
              const bytes = new Uint8Array(chunk.buffer.slice(chunk.byteOffset, chunk.byteOffset + chunk.byteLength));
              const rate = port.rate === 'baud' ? port.opened.at(-1).baudRate / 10 : port.rate;
              // A write that is given up (abort()) ends at once, as a browser's does: what it had is not sent.
              const signal = controller.signal;
              const aborted = new Promise((r) => signal.addEventListener('abort', r, { once: true }));
              if (rate > 0) await Promise.race([sleep((bytes.byteLength * 1000) / rate), aborted]);
              while (port.held && port.plugged && port.isOpen && !signal.aborted) await Promise.race([new Promise((r) => (port._release = r)), aborted]);
              if (signal.aborted) throw signal.reason;
              if (!port.plugged) throw fail('The device has been lost.', 'NetworkError');
              port.written += bytes.byteLength;
              port.onData?.(bytes);
              if (port.loopback) await port.receive(bytes);
            },
            abort() {
              port._writable = null;
              port.release();
            },
            close() {
              port._writable = null;
            },
          },
          { highWaterMark: 4096, size: (chunk) => chunk.byteLength },
        );
      }
      return this._writable;
    }

    async setSignals(signals) {
      if (!this.isOpen) throw fail('The port is closed.', 'InvalidStateError');
      await sleep(1);
      if (!this.plugged) throw fail('Failed to set control signals.', 'NetworkError');
      const was = this.signals.break;
      Object.assign(this.signals, signals);
      this.signalLog.push({ ...signals, at: performance.now() });
      // The plug loops the wire back: a break sent is a break received.
      if (this.signals.break && !was && this.loopback) this.lineError('BreakError');
    }

    async getSignals() {
      if (!this.isOpen) throw fail('The port is closed.', 'InvalidStateError');
      await sleep(1);
      if (!this.plugged) throw fail('Failed to get control signals.', 'NetworkError');
      const { dataTerminalReady: dtr, requestToSend: rts } = this.signals;
      return { dataCarrierDetect: dtr, dataSetReady: dtr, clearToSend: rts, ringIndicator: false };
    }

    // --- the test's side -------------------------------------------------------------------

    /** Bytes arrive at the port (from the device, or looped back): waits while the reader has taken none of what is there. */
    async receive(bytes) {
      for (;;) {
        if (!this.isOpen || !this.plugged) return;
        const stream = this.readable;
        const controller = this._controller;
        if (stream && controller && controller.desiredSize > 0) return controller.enqueue(bytes);
        await new Promise((r) => (this._room = r));
      }
    }

    /** The stream of what comes ends in `name` (BreakError, FramingError, ParityError, BufferOverrunError); the port has a new one. */
    lineError(name) {
      const controller = this._controller;
      this._readable = null;
      this._controller = null;
      controller?.error(fail(name, name));
      this._wake();
    }

    /**
     * Its read fails as a lost device's (NetworkError) and it has no readable until it is opened again, while the host
     * still lists it: a browser's order when a device is pulled out, whose disconnect (unplug()) comes a moment later.
     */
    lose() {
      this._lost = true;
      this.lineError('NetworkError');
    }

    /** Lets held writes go on. */
    release() {
      this.held = false;
      const release = this._release;
      this._release = null;
      release?.();
    }

    /** Pulled out: its streams end as a lost device's, the host says `disconnect`. */
    unplug() {
      if (!this.plugged) return;
      this.plugged = false;
      this._end(fail('The device has been lost.', 'NetworkError'));
      this.isOpen = false;
      for (const listener of [...listeners.disconnect]) listener({ target: this });
    }

    /** Plugged in again: the host says `connect`. */
    replug() {
      if (this.plugged) return;
      this.plugged = true;
      for (const listener of [...listeners.connect]) listener({ target: this });
    }

    _wake() {
      const room = this._room;
      this._room = null;
      room?.();
    }

    _end(error) {
      const controller = this._controller;
      this._readable = null;
      this._writable = null;
      this._controller = null;
      try {
        if (error) controller?.error(error);
        else controller?.close();
      } catch {
        // Ended already.
      }
      this._wake();
      const release = this._release;
      this._release = null;
      release?.();
    }
  }

  return {
    /** What the kernel is given as the host's serial ports. */
    serial: {
      getPorts: async () => {
        await sleep(1);
        return ports.filter((p) => p.plugged);
      },
      addEventListener: (type, listener) => void listeners[type]?.add(listener),
      removeEventListener: (type, listener) => void listeners[type]?.delete(listener),
    },
    /**
     * A port the user granted, plugged in: as after a page's requestPort(), the host says nothing of it until it is asked.
     * @param {FakePortOptions} [options]
     */
    grant(options = {}) {
      const port = new FakePort(options);
      ports.push(port);
      return port;
    },
    /** The user took the grant back (SerialPort.forget()): gone from the host's ports without a word. */
    forget(port) {
      const i = ports.indexOf(port);
      if (i >= 0) ports.splice(i, 1);
    },
    ports,
  };
}
