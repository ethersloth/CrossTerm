#include <QApplication>
#include <QGuiApplication>
#include <QIcon>
#include <QPixmap>
#include <QSettings>
#include <QSize>
#include <QSplashScreen>
#include <QPainter>
#include <QEventLoop>
#include <QFontDatabase>
#include <QTimer>
#include <cstdio>
#include "MainWindow.h"
#include "ui/Theme.h"

namespace {
class StartupSplash final : public QSplashScreen
{
public:
    StartupSplash()
        : QSplashScreen(QPixmap(QStringLiteral(":/startup/assets/crossterm2/splash-background.png"))
                            .scaledToWidth(720, Qt::SmoothTransformation))
    {
    }

    void setStage(const QString &label, int completed)
    {
        m_label = label;
        m_completed = qBound(0, completed, 3);
        update();
        QCoreApplication::processEvents(QEventLoop::ExcludeUserInputEvents);
    }

protected:
    void drawContents(QPainter *painter) override
    {
        const int left = width() / 10;
        const int right = width() - left;
        const int top = height() - 68;
        painter->fillRect(QRect(0, top - 12, width(), height() - top + 12), QColor(6, 8, 25, 215));
        QFont mono = QFontDatabase::systemFont(QFontDatabase::FixedFont);
        mono.setPointSize(10);
        painter->setFont(mono);
        painter->setPen(QColor(220, 227, 255));
        painter->drawText(QRect(left, top, right - left, 24), Qt::AlignLeft | Qt::AlignVCenter, m_label);
        painter->setPen(QColor(72, 230, 226));
        painter->drawRect(QRect(left, top + 32, right - left, 8));
        if (m_completed > 0)
            painter->fillRect(QRect(left + 2, top + 34,
                                    (right - left - 3) * m_completed / 3, 5), QColor(72, 230, 226));
    }

private:
    QString m_label;
    int m_completed = 0;
};
}

int main(int argc, char *argv[])
{
    const QByteArray askpassPassword = qgetenv("CROSSTERM_SSH_ASKPASS_PASSWORD");
    if (!askpassPassword.isEmpty()
        || (argc >= 2 && QString::fromLocal8Bit(argv[1]) == QStringLiteral("--ssh-askpass"))) {
        std::fputs(askpassPassword.constData(), stdout);
        std::fputc('\n', stdout);
        return 0;
    }

    QApplication app(argc, argv);
    QApplication::setOrganizationName("EtherSloth");
    QApplication::setApplicationName("CrossTerm2Preview");
    QApplication::setApplicationVersion("2.0.0-preview.2");
    QGuiApplication::setDesktopFileName(QStringLiteral("crossterm"));

    QIcon appIcon;
    const QPixmap baseIcon(QStringLiteral(":/icons/assets/cross_term_logo.png"));
    if (!baseIcon.isNull()) {
        const QList<int> sizes = {16, 24, 32, 48, 64, 96, 128, 256, 512};
        for (int size : sizes) {
            appIcon.addPixmap(baseIcon.scaled(size,
                                              size,
                                              Qt::KeepAspectRatio,
                                              Qt::SmoothTransformation));
        }
    }

    const QSettings settings;
    Theme::instance().apply(Theme::modeFromString(
        settings.value(QStringLiteral("global/theme"), QStringLiteral("vaporwave")).toString()));

    app.setWindowIcon(appIcon);
    QApplication::setWindowIcon(appIcon);

    StartupSplash splash;
    const bool showSplash = settings.value(QStringLiteral("global/showSplash"), true).toBool()
        && !splash.pixmap().isNull();
    if (showSplash) {
        splash.show();
        splash.setStage(QStringLiteral("Initializing workspace"), 0);
    }

    MainWindow window(nullptr, [&](const QString &label, int stage) {
        if (showSplash)
            splash.setStage(label, stage);
    });
    window.setWindowIcon(appIcon);
    window.show();
    if (showSplash)
        splash.finish(&window);

    // Explicit harness hook for headless packaging checks. Normal startup never waits.
    if (app.arguments().contains(QStringLiteral("--smoke-test")))
        QTimer::singleShot(250, &window, &QWidget::close);

    return app.exec();
}
