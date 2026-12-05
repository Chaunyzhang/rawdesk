import { EventEmitter } from 'node:events';
import type { HostPeer } from './host-session.js';

// Preserve the supervisor's per-tree listeners while changing its physical IPC
// carrier. Replies from the retired generation cannot enter the successor.
export class SharedTreePeer extends EventEmitter implements HostPeer {
  private carrier: HostPeer;
  private readonly message = (packet: object) => this.emit('message', packet);
  private readonly disconnected = () => this.emit('disconnect');
  private readonly closed = () => this.emit('exit');
  constructor(peer: HostPeer) { super(); this.carrier = peer; this.listen(peer); }
  private listen(peer: HostPeer) {
    peer.on('message', this.message);
    peer.once('disconnect', this.disconnected);
    peer.once('exit', this.closed);
  }
  move(peer: HostPeer) {
    this.carrier.off('message', this.message);
    this.carrier.off('disconnect', this.disconnected);
    this.carrier.off('exit', this.closed);
    const old = this.carrier;
    this.carrier = peer;
    this.listen(peer);
    this.emit('carrierChanged');
    old.kill?.('SIGTERM');
  }
  get pid() { return this.carrier.pid; }
  get connected() { return this.carrier.connected; }
  send(message: object, done?: (error: Error | null) => void) { return this.carrier.send(message, done); }
  disconnect() { this.carrier.disconnect(); }
  unref() { this.carrier.unref?.(); }
  kill() { return this.carrier.kill?.('SIGTERM') ?? false; }
}
