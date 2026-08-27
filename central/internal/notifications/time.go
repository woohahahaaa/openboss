package notifications

import (
	"time"
)

func nowUnixNano() int64 {
	return time.Now().UnixNano()
}

func nowClock() string {
	d := time.Now()
	return fmt2(d.Hour(), d.Minute(), d.Second())
}

func fmt2(h, m, s int) string {
	const two = "0123456789"
	b := make([]byte, 8)
	b[0] = two[h/10]
	b[1] = two[h%10]
	b[2] = ':'
	b[3] = two[m/10]
	b[4] = two[m%10]
	b[5] = ':'
	b[6] = two[s/10]
	b[7] = two[s%10]
	return string(b)
}
