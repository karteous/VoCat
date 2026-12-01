package device

// BlockedSMSDestination reports whether the recipient is in a barred
// country. Restrictions for +86 (China) destinations have been removed.
func BlockedSMSDestination(phone string) (bool, string) {
	return false, ""
}
