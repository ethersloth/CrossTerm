#pragma once

#include <QByteArray>
#include <QJsonObject>
#include <QList>

// Bounded parser for JSON server-sent events. It tolerates network chunk splits.
class SseParser
{
public:
    QList<QJsonObject> feed(const QByteArray &chunk);
    bool overflowed() const { return m_overflowed; }
    void reset();

private:
    QByteArray m_pending;
    bool m_overflowed = false;
};
