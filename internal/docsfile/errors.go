package docsfile

import "errors"

// Codes of the errors that Read and Write return. They are also the codes of the
// JSON body that the file API sends with the status 422.
const (
	CodeInvalid  = "docs-invalid"
	CodeNewer    = "docs-newer"
	CodeTooLarge = "docs-too-large"
)

// Error is a typed error of the .docs format. Code is one of the Code constants.
type Error struct {
	Code    string
	Message string
}

func (e *Error) Error() string { return "docsfile: " + e.Code + ": " + e.Message }

func invalid(msg string) error  { return &Error{Code: CodeInvalid, Message: msg} }
func tooLarge(msg string) error { return &Error{Code: CodeTooLarge, Message: msg} }
func newer(msg string) error    { return &Error{Code: CodeNewer, Message: msg} }

// CodeOf returns the code of err, or the empty string when err is not an Error.
func CodeOf(err error) string {
	if e, ok := errors.AsType[*Error](err); ok {
		return e.Code
	}
	return ""
}
