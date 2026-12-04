#if RAWDESK_SIMULATED
import KeyAgentSupport

// Only a separately compiled development instance includes this backend.
func simulatedPresence(_ reason: String, instance: Instance) throws {}
#endif
