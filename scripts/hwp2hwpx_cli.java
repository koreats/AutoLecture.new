import kr.dogfoot.hwp2hwpx.Hwp2Hwpx;
import kr.dogfoot.hwplib.object.HWPFile;
import kr.dogfoot.hwplib.reader.HWPReader;
import kr.dogfoot.hwpxlib.object.HWPXFile;
import kr.dogfoot.hwpxlib.writer.HWPXWriter;

public class hwp2hwpx_cli {
    public static void main(String[] args) throws Exception {
        if (args.length != 2) {
            System.err.println("Usage: java hwp2hwpx_cli.java <input.hwp> <output.hwpx>");
            System.exit(1);
        }

        String inputPath = args[0];
        String outputPath = args[1];

        HWPFile fromFile = HWPReader.fromFile(inputPath);
        HWPXFile toFile = Hwp2Hwpx.toHWPX(fromFile);
        HWPXWriter.toFilepath(toFile, outputPath);
    }
}
